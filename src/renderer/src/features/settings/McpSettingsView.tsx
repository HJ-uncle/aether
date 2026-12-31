import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type JSX, type ReactNode } from 'react'
import { requestOrThrow } from '@renderer/core/engine/client'
import { getEngineSource, getEngineStorageKey, subscribeEngineSource } from '@renderer/core/engine/source'
import { subscribeResourceCatalogueChanges } from '@renderer/core/engine/resource-catalogue'
import { setPluginConnectorSecret } from '@renderer/core/engine/plugins'
import { toast } from '@renderer/core/toast'
import { t as tr, useT } from '@renderer/core/i18n'
import { mcpToolDisplayName } from '@renderer/core/engine/tool-labels'
import { useApp } from '@renderer/core/app-context'
import { sessionWorkspaceContext } from '@renderer/core/workspace/fs-client'
import { useSessionState } from '@renderer/features/sessions/state'
import { SettingsContent, SettingsGroup, SettingsDisclosure, Toggle } from './SettingsGroup'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { Dialog } from '@renderer/ui/Dialog'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Icon } from '@renderer/ui/icons'
import { JsonCodeEditor } from '@renderer/ui/JsonCodeEditor'
import { Popover } from '@renderer/ui/Popover'
import { Spinner } from '@renderer/ui/ui-primitives'
import { Select } from '@renderer/ui/Select'
import { parseMcpTimeout } from './mcp-config'
import './mcp-settings.css'
import './settings-pages.css'

type Transport = 'stdio' | 'sse' | 'http' | 'streamableHttp'
interface McpServer {
  id: string; name: string; description?: string; transportType: Transport; url?: string; command?: string; args?: string[]; env?: Record<string, string>; headers?: Record<string, string>; disabledTools?: string[]; timeoutMs?: number; enabled?: boolean; scope?: 'project' | 'global'; isBuiltIn?: boolean
  managedByPluginId?: string; connectorId?: string; authStatus?: 'ready' | 'needs_auth'
}
interface McpTool { name: string; description?: string }
function compactMcpToolDescription(description?: string): string {
  if (!description) return ''
  const clean = description.replace(/\s+/g, ' ').trim()
  const first = clean.split(/[。；.;!?]/)[0]?.trim() || clean
  return first.length > 72 ? `${first.slice(0, 72)}…` : first
}
interface FormState { id: string; name: string; transportType: Transport; url: string; command: string; args: string; env: string; headers: string; disabledTools: string; description: string; scope: 'project' | 'global'; timeoutMs: string }
const blank: FormState = { id: '', name: '', transportType: 'stdio', url: '', command: '', args: '', env: '{}', headers: '{}', disabledTools: '', description: '', scope: 'project', timeoutMs: '' }
function parseJson(value: string, label: string): Record<string, string> { const parsed = JSON.parse(value || '{}'); if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error(tr('settings.mcp.error.jsonObject', { label })); return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)])) }
/** MCP servers are managed here so stdio and HTTP connections are exercised through the same engine boundary as chat. */
export function McpSettingsView(): JSX.Element {
  const { engine, ready } = useApp()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const sessionState = useSessionState(getEngineStorageKey())
  const task = sessionState.tasks.find(item => item.id === sessionState.activeTaskId)
  const remote = engine.snapshot.mode === 'remote'
  const projectRoot = task ? task.workspacePath : sessionState.homeWorkspacePath
  const scope = JSON.stringify([source, task?.id, projectRoot])
  // A Work task may own a private engine directory even when its saved folder is null.
  // Resolve the same read-only binding as its file panel; never rebind it to the default project.
  if (task && task.status !== 'draft') return <McpSessionSettings key={scope}
    source={source} remote={remote} ready={ready} sessionId={task.id} workspaceHint={projectRoot} />
  return <McpSettingsContent key={scope} source={source} remote={remote} projectRoot={projectRoot} />
}

function McpSessionSettings({ source, remote, ready, sessionId, workspaceHint }: {
  source: number; remote: boolean; ready: boolean; sessionId: string; workspaceHint: string | null
}): JSX.Element {
  const t = useT()
  const [resolved, setResolved] = useState<{ root: string; epoch?: string } | { error: string } | null>(null)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!ready) return
    let current = true
    void sessionWorkspaceContext(sessionId, workspaceHint).then(context => {
      if (current && source === getEngineSource()) setResolved({ root: context.root, ...(context.epoch ? { epoch: context.epoch } : {}) })
    }).catch((cause: unknown) => {
      if (current && source === getEngineSource()) setResolved({ error: cause instanceof Error ? cause.message : tr('settings.mcp.session.errorReadRoot') })
    })
    return () => { current = false }
  }, [source, ready, sessionId, workspaceHint, retry])
  if (ready && resolved && 'root' in resolved) return <McpSettingsContent source={source} remote={remote} projectRoot={resolved.root} sessionId={sessionId} bindingEpoch={resolved.epoch} />
  return <div className="settings-view settings-view--mcp"><SettingsGroup title={t('settings.mcp.session.groupTitle')}>
    <SettingsContent>{!ready ? <span role="status">{t('settings.mcp.session.connectFirst')}</span>
      : resolved && 'error' in resolved ? <div><div role="alert"><ErrorText message={resolved.error} fallback={t('settings.mcp.session.errorConfirmRoot')} /></div>
        <button type="button" className="btn" onClick={() => { setResolved(null); setRetry(value => value + 1) }}>{t('settings.mcp.session.retryReadRoot')}</button></div>
        : <span role="status">{t('settings.mcp.session.confirmingRoot')}</span>}</SettingsContent>
  </SettingsGroup></div>
}

function McpSettingsContent({ source, remote, projectRoot, sessionId, bindingEpoch }: { source: number; remote: boolean; projectRoot: string | null; sessionId?: string; bindingEpoch?: string }): JSX.Element {
  const t = useT()
  const query = useMemo((): Record<string, string> => sessionId
    ? { sessionId, ...(projectRoot ? { workspaceRoot: projectRoot } : {}), ...(bindingEpoch ? { bindingEpoch } : {}) }
    : projectRoot ? { path: projectRoot } : { scope: 'global' }, [projectRoot, sessionId, bindingEpoch])
  const initialForm = useMemo<FormState>(() => ({ ...blank, scope: projectRoot ? 'project' : 'global' }), [projectRoot])
  const scopeOptions = projectRoot
    ? [{ value: 'project', label: t('settings.mcp.scope.project') }, { value: 'global', label: t('settings.mcp.scope.global') }]
    : [{ value: 'global', label: t('settings.mcp.scope.global') }]
  const [servers, setServers] = useState<McpServer[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [form, setForm] = useState<FormState>(initialForm)
  const [editing, setEditing] = useState<string | null>(null)
  const [formBusy, setFormBusy] = useState(false)
  const [busyServers, setBusyServers] = useState<ReadonlySet<string>>(() => new Set())
  const busyServersRef = useRef(busyServers)
  busyServersRef.current = busyServers
  const serverKey = (server: Pick<McpServer, 'id' | 'scope'>): string => `${server.scope ?? 'project'}:${server.id}`
  const withServerBusy = async (key: string, fn: () => Promise<void>): Promise<void> => {
    if (busyServersRef.current.has(key)) return
    setBusyServers(current => { const next = new Set(current); next.add(key); return next })
    try { await fn() } finally {
      setBusyServers(current => {
        if (!current.has(key)) return current
        const next = new Set(current)
        next.delete(key)
        return next
      })
    }
  }
  const [error, setError] = useState('')
  const [secretTarget, setSecretTarget] = useState<{ pluginId: string; connectorId: string; serverName: string; secretKey: string } | null>(null)
  const [secretValue, setSecretValue] = useState('')
  const [secretBusy, setSecretBusy] = useState(false)
  const [discoveredTools, setDiscoveredTools] = useState<Record<string, McpTool[]>>({})
  const [testSummaries, setTestSummaries] = useState<Record<string, McpTestSummary>>({})
  const [formOpen, setFormOpen] = useState(false)
  const [jsonOpen, setJsonOpen] = useState(false)
  const [jsonText, setJsonText] = useState('{\n  "mcpServers": {}\n}')
  const [jsonScope, setJsonScope] = useState<'project' | 'global'>(initialForm.scope)
  const [jsonBusy, setJsonBusy] = useState(false)
  const jsonId = useId(), fileInput = useRef<HTMLInputElement>(null)
  const mounted = useRef(true), refreshSequence = useRef(0), loadedOnce = useRef(false)
  const isCurrent = useCallback(() => mounted.current && source === getEngineSource(), [source])
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; refreshSequence.current++ } }, [])
  const refresh = useCallback(async (silent = false) => {
    if (!isCurrent()) return
    const sequence = ++refreshSequence.current
    setError(''); setLoadError('')
    if (!silent && !loadedOnce.current) setLoading(true)
    try {
      const next = await requestOrThrow<McpServer[]>({ method: 'GET', path: '/mcp/servers', query })
      if (isCurrent() && sequence === refreshSequence.current) {
        loadedOnce.current = true
        setServers(next)
      }
    } catch (e) { if (isCurrent() && sequence === refreshSequence.current) setLoadError(e instanceof Error ? e.message : String(e)) }
    finally { if (isCurrent() && sequence === refreshSequence.current) setLoading(false) }
  }, [query, isCurrent])
  useEffect(() => {
    loadedOnce.current = false
    setServers([]); setDiscoveredTools({}); setTestSummaries({}); setError(''); setForm(initialForm); setEditing(null); setFormOpen(false)
    void refresh()
  }, [refresh, initialForm])
  useEffect(() => subscribeResourceCatalogueChanges(['mcp', 'plugin'], change => {
    setDiscoveredTools(current => { const next = { ...current }; delete next[change.id]; return next })
    setTestSummaries(current => { const next = { ...current }; delete next[change.id]; return next })
    void refresh(true)
  }), [refresh, source])
  const hasAdvancedFields = useMemo(() => {
    const hasObjectEntries = (raw: string): boolean => {
      const trimmed = raw.trim()
      if (!trimmed || trimmed === '{}') return false
      try {
        const parsed: unknown = JSON.parse(trimmed)
        return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0)
      } catch {
        return true
      }
    }
    return hasObjectEntries(form.transportType === 'stdio' ? form.env : form.headers)
      || Boolean(form.disabledTools.trim())
      || Boolean(form.timeoutMs.trim())
  }, [form.disabledTools, form.env, form.headers, form.timeoutMs, form.transportType])
  const [advancedDefaultOpen, setAdvancedDefaultOpen] = useState(false)
  const update = (key: keyof FormState, value: string): void => setForm(prev => ({ ...prev, [key]: value }))
  const reset = (): void => { setForm(initialForm); setEditing(null); setFormOpen(false); setAdvancedDefaultOpen(false) }
  const save = async (): Promise<void> => {
    if (!isCurrent() || !form.id.trim() || !form.name.trim() || formBusy || (form.scope === 'project' && !projectRoot)) return
    setFormBusy(true); setError('')
    try {
      const body: Record<string, unknown> = { name: form.name.trim(), description: form.description.trim(), transportType: form.transportType, scope: form.scope, disabledTools: form.disabledTools.split(/\r?\n|,/).map(s => s.trim()).filter(Boolean) }
      const timeoutMs = parseMcpTimeout(form.timeoutMs)
      if (timeoutMs !== undefined) body.timeoutMs = timeoutMs
      else if (editing) body.timeoutMs = null
      if (!editing) body.enabled = true
      if (form.transportType === 'stdio') {
        const rawArgs = form.args.trim()
        let args: string[]
        if (rawArgs.startsWith('[')) {
          const parsed: unknown = JSON.parse(rawArgs)
          if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string')) throw new Error(t('settings.mcp.config.error.argsStringArray'))
          args = parsed
        } else args = form.args.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
        body.command = form.command.trim(); body.args = args; body.env = parseJson(form.env, t('settings.mcp.config.field.env'))
      }
      else { body.url = form.url.trim(); body.headers = parseJson(form.headers, t('settings.mcp.config.field.headers')) }
      if (!editing) body.id = form.id.trim().toLowerCase()
      await requestOrThrow({ method: editing ? 'PATCH' : 'POST', path: editing ? `/mcp/servers/${encodeURIComponent(editing)}` : '/mcp/servers', query: editing ? { ...(query ?? {}), scope: form.scope } : query, body })
      reset(); await refresh(true); toast.success(t('settings.mcp.toast.saved'))
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setFormBusy(false) }
  }
  // JSON preserves empty arguments and significant whitespace when an existing command is edited.
  const edit = (server: McpServer): void => {
    const hasServerAdvanced =
      Object.keys(server.env ?? {}).length > 0 ||
      Object.keys(server.headers ?? {}).length > 0 ||
      (server.disabledTools?.length ?? 0) > 0 ||
      server.timeoutMs !== undefined
    setEditing(server.id)
    setAdvancedDefaultOpen(hasServerAdvanced)
    setFormOpen(true)
    setForm({ id: server.id, name: server.name, description: server.description ?? '', transportType: server.transportType, url: server.url ?? '', command: server.command ?? '', args: JSON.stringify(server.args ?? [], null, 2), env: JSON.stringify(server.env ?? {}, null, 2), headers: JSON.stringify(server.headers ?? {}, null, 2), disabledTools: (server.disabledTools ?? []).join('\n'), scope: server.scope ?? 'project', timeoutMs: server.timeoutMs === undefined ? '' : String(server.timeoutMs) })
  }
  const toggle = async (server: McpServer, enabled: boolean): Promise<void> => {
    const key = serverKey(server)
    if (busyServersRef.current.has(key) || !isCurrent()) return
    setError('')
    const previous = server.enabled
    setServers(current => current.map(item => serverKey(item) === key ? { ...item, enabled } : item))
    try {
      await requestOrThrow({ method: 'POST', path: `/mcp/servers/${encodeURIComponent(server.id)}/${enabled ? 'enable' : 'disable'}`, query: { ...(query ?? {}), scope: server.scope ?? 'project' } })
    } catch (e) {
      if (isCurrent()) {
        setServers(current => current.map(item => serverKey(item) === key ? { ...item, enabled: previous } : item))
        setError(e instanceof Error ? e.message : String(e))
      }
    }
  }
  const remove = async (server: McpServer): Promise<void> => { const key = serverKey(server); if (busyServersRef.current.has(key) || !isCurrent()) return; const confirmed = await confirmDialog({ title: t('settings.mcp.confirmDelete.title'), body: t('settings.mcp.confirmDelete.body', { name: server.name || server.id }), confirmText: t('settings.mcp.action.delete'), danger: true }); if (!confirmed || !isCurrent()) return; await withServerBusy(key, async () => { setError(''); try { await requestOrThrow({ method: 'DELETE', path: `/mcp/servers/${encodeURIComponent(server.id)}`, query: { ...(query ?? {}), scope: server.scope ?? 'project' } }); await refresh(true); toast.success(t('settings.mcp.toast.deleted')) } catch (e) { setError(e instanceof Error ? e.message : String(e)) } }) }
  const test = async (server: McpServer): Promise<void> => withServerBusy(serverKey(server), async () => { setError(''); try { const result = await requestOrThrow<McpTestResponse>({ method: 'POST', path: `/mcp/servers/${encodeURIComponent(server.id)}/test`, timeoutMs: server.timeoutMs, query: { ...(query ?? {}), scope: server.scope ?? 'project' } }); setDiscoveredTools(current => ({ ...current, [server.id]: result.tools ?? [] })); setTestSummaries(current => ({ ...current, [server.id]: { toolCount: result.toolCount, resourceCount: typeof result.resourceCount === 'number' ? result.resourceCount : undefined, promptCount: typeof result.promptCount === 'number' ? result.promptCount : undefined, capabilities: normalizeMcpCapabilities(result.capabilities) } })); const parts = [t('settings.mcp.test.toolsFound', { count: result.toolCount })]; if (typeof result.resourceCount === 'number') parts.push(t('settings.mcp.test.resourcesFound', { count: result.resourceCount })); if (typeof result.promptCount === 'number') parts.push(t('settings.mcp.test.promptsFound', { count: result.promptCount })); toast.success(t('settings.mcp.toast.testSuccess', { name: server.name, summary: parts.join(t('settings.mcp.common.listSep')) })) } catch (e) { setError(e instanceof Error ? e.message : String(e)) } })
  const normalizeToolSegment = (value: string): string => value.replace(/[^a-zA-Z0-9_-]/g, '_')
  const toolDefinitionName = (server: McpServer, tool: McpTool): string => {
    const prefix = `mcp_${normalizeToolSegment(server.id)}_`
    return tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name
  }
  const toggleTool = async (server: McpServer, tool: McpTool, enabled: boolean): Promise<void> => {
    const key = serverKey(server)
    const name = toolDefinitionName(server, tool)
    const previousDisabled = server.disabledTools ?? []
    const disabled = new Set(previousDisabled)
    if (enabled) {
      for (const item of [...disabled]) {
        if (item === name || normalizeToolSegment(item) === name) disabled.delete(item)
      }
    } else {
      disabled.add(name)
    }
    const nextDisabled = [...disabled]
    setError('')
    setServers(current => current.map(item => serverKey(item) === key ? { ...item, disabledTools: nextDisabled } : item))
    try {
      await requestOrThrow({ method: 'PATCH', path: `/mcp/servers/${encodeURIComponent(server.id)}`, query: { ...(query ?? {}), scope: server.scope ?? 'project' }, body: { disabledTools: nextDisabled } })
    } catch (e) {
      if (isCurrent()) {
        setServers(current => current.map(item => serverKey(item) === key ? { ...item, disabledTools: previousDisabled } : item))
        setError(e instanceof Error ? e.message : String(e))
      }
    }
  }
  const openSecretDialog = (server: McpServer): void => {
    if (!server.managedByPluginId || !server.connectorId) return
    const placeholder = Object.values(server.headers ?? {}).join(' ').match(/\$\{secret:([a-zA-Z0-9_.-]+)\}/)?.[1] ?? 'api_token'
    setSecretTarget({ pluginId: server.managedByPluginId, connectorId: server.connectorId, serverName: server.name || server.id, secretKey: placeholder })
    setSecretValue('')
    setError('')
  }
  const saveSecret = async (): Promise<void> => {
    if (!secretTarget || !secretValue.trim() || secretBusy) return
    setSecretBusy(true)
    setError('')
    try {
      await setPluginConnectorSecret(secretTarget.pluginId, secretTarget.connectorId, secretTarget.secretKey, secretValue.trim())
      setSecretTarget(null)
      setSecretValue('')
      await refresh(true)
      toast.success(t('settings.mcp.toast.secretSaved'))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSecretBusy(false)
    }
  }
  const exportJson = async (): Promise<void> => {
    if (!isCurrent() || (jsonScope === 'project' && !projectRoot)) return
    setJsonBusy(true); setError('')
    try {
      const value = await requestOrThrow<{ mcpServers: Record<string, unknown> }>({ method: 'GET', path: '/mcp/config/export', query: { ...(query ?? {}), scope: jsonScope } })
      setJsonText(JSON.stringify(value, null, 2)); toast.success(t('settings.mcp.toast.jsonLoaded'))
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setJsonBusy(false) }
  }
  const importJson = async (): Promise<void> => {
    if (!isCurrent() || (jsonScope === 'project' && !projectRoot)) return
    setJsonBusy(true); setError('')
    try {
      const config: unknown = JSON.parse(jsonText)
      await requestOrThrow({ method: 'POST', path: '/mcp/config/import', query, body: { scope: jsonScope, config } })
      await refresh(true); toast.success(t('settings.mcp.toast.jsonSaved'))
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setJsonBusy(false) }
  }
  const readJsonFile = async (file: File | undefined): Promise<void> => {
    if (!file) return
    try { setJsonText(await file.text()); toast.success(t('settings.mcp.toast.jsonFileLoaded', { filename: file.name })) } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
  }
  return <div className="settings-view settings-view--mcp">
    <section className="mcp-servers" aria-label={t('settings.mcp.session.groupTitle')}>
      <header className="mcp-servers__header">
        <div><h2>{t('settings.mcp.header.title')} <span>{servers.length}</span></h2><p>{t('settings.mcp.header.description')}</p></div>
        <div className="mcp-toolbar">
          <button type="button" className="mcp-icon-button" aria-label={t('settings.mcp.refreshAria')} title={t('settings.mcp.refresh')} disabled={loading} onClick={() => void refresh()}>
            {loading ? <Spinner size={15} /> : <Icon name="sync" size={15} />}
          </button>
          <button type="button" className="btn btn--primary" onClick={() => { setError(''); setForm(initialForm); setEditing(null); setFormOpen(true) }}>
            <Icon name="plus" size={14} />{t('settings.mcp.addServer')}
          </button>
        </div>
      </header>
      <div className="mcp-context">
        <Icon name={remote ? 'cloud-upload-outline' : 'folder-outline'} size={14} />
        <span>{projectRoot ? t('settings.mcp.context.currentProject') : t('settings.mcp.context.globalConfig')}</span>
        <span className="mcp-context__path" title={projectRoot ?? undefined}>{projectRoot ?? t('settings.mcp.context.noProject')}</span>
      </div>
      {loadError ? <InlineNotice className="mcp-message is-error" tone="error" onDismiss={() => setLoadError('')}><ErrorText message={loadError} fallback={t('settings.mcp.error.loadFailed')} /></InlineNotice> : null}
      {!formOpen && error ? <InlineNotice className="mcp-message is-error" tone="error" onDismiss={() => setError('')}>{error}</InlineNotice> : null}
      <div className="mcp-server-list" aria-busy={loading}>
        {servers.length === 0 ? <div className="mcp-empty" role="status">
          {loading ? <Spinner size={20} /> : <Icon name={loadError ? 'alert-circle' : 'package-variant-closed'} size={24} />}
          <div><strong>{loading ? t('settings.mcp.empty.loadingTitle') : loadError ? t('settings.mcp.empty.errorTitle') : t('settings.mcp.empty.noneTitle')}</strong>
            <p>{loading ? t('settings.mcp.empty.loadingDesc') : loadError ? t('settings.mcp.empty.errorDesc') : t('settings.mcp.empty.noneDesc')}</p></div>
        </div> : servers.map(server => { const key = serverKey(server); return <McpServerRow key={key}
          server={server} busy={busyServers.has(key)} tools={discoveredTools[server.id]} testSummary={testSummaries[server.id]}
          onToggle={value => void toggle(server, value)} onTest={() => void test(server)}
          onEdit={() => { setError(''); edit(server) }} onRemove={() => void remove(server)}
          onConfigureSecret={() => openSecretDialog(server)}
          onToggleTool={(tool, enabled) => void toggleTool(server, tool, enabled)} /> })}
      </div>
    </section>

    <section className="mcp-json">
      <button type="button" className="mcp-json__disclosure" aria-label={t('settings.mcp.json.title')} aria-expanded={jsonOpen} aria-controls={jsonId} onClick={() => setJsonOpen(value => !value)}>
        <Icon name="file" size={18} />
        <span><strong>{t('settings.mcp.json.title')}</strong><small>{t('settings.mcp.json.description')}</small></span>
        <Icon name={jsonOpen ? 'chevron-up' : 'chevron-down'} size={15} />
      </button>
      {jsonOpen ? <div id={jsonId} className="mcp-json__body" role="region" aria-label={t('settings.mcp.json.regionAria')}>
        <div className="mcp-json__toolbar">
          <div className="mcp-json__scope"><span>{t('settings.mcp.json.saveTo')}</span><Select ariaLabel={t('settings.mcp.json.scopeAria')} value={jsonScope} disabled={jsonBusy || !projectRoot}
            onChange={value => { if (value === 'project' || value === 'global') setJsonScope(value) }} options={scopeOptions} /></div>
          <div className="mcp-toolbar">
            <input ref={fileInput} type="file" accept=".json,application/json" hidden onChange={event => { void readJsonFile(event.target.files?.[0]); event.target.value = '' }} />
            <button type="button" className="btn" disabled={jsonBusy} onClick={() => fileInput.current?.click()}>{t('settings.mcp.json.importFile')}</button>
            <button type="button" className="btn" disabled={jsonBusy} onClick={() => void exportJson()}>{t('settings.mcp.json.loadCurrent')}</button>
          </div>
        </div>
        <JsonCodeEditor value={jsonText} onChange={setJsonText} disabled={jsonBusy} ariaLabel={t('settings.mcp.json.editorAria')} className="mcp-json__editor" />
        <div className="mcp-json__footer">
          <p>{t('settings.mcp.json.footer')}</p>
          <button type="button" className="btn btn--primary" disabled={jsonBusy || !jsonText.trim()} onClick={() => void importJson()}>{jsonBusy ? t('settings.mcp.json.applying') : t('settings.mcp.json.apply')}</button>
        </div>
      </div> : null}
    </section>

    {formOpen ? <Dialog title={editing ? t('settings.mcp.dialog.editTitle') : t('settings.mcp.dialog.addTitle')} width={640} className="mcp-editor" closeDisabled={formBusy} onClose={reset}
      footer={<><button type="button" className="btn" disabled={formBusy} onClick={reset}>{t('settings.mcp.dialog.cancel')}</button>
        <button type="submit" form={jsonId + '-form'} className="btn btn--primary" disabled={formBusy || !form.id.trim() || !form.name.trim()}>{formBusy ? t('settings.mcp.dialog.saving') : t('settings.mcp.dialog.save')}</button></>}>
      <form id={jsonId + '-form'} className="mcp-form" onSubmit={event => { event.preventDefault(); void save() }}>
        <McpFormField label={t('settings.mcp.form.name')}><input className="ui-input" value={form.name} disabled={formBusy} onChange={event => update('name', event.target.value)} placeholder={t('settings.mcp.form.namePlaceholder')} aria-label={t('settings.mcp.form.nameAria')} /></McpFormField>
        <McpFormField label={t('settings.mcp.form.id')}><input className="ui-input" value={form.id} disabled={Boolean(editing) || formBusy} onChange={event => update('id', event.target.value)} placeholder={t('settings.mcp.form.idPlaceholder')} aria-label={t('settings.mcp.form.idAria')} /></McpFormField>
        <McpFormField label={t('settings.mcp.form.transport')}><Select value={form.transportType} disabled={formBusy} onChange={value => update('transportType', value)} ariaLabel={t('settings.mcp.form.transportAria')}
          options={[{ value: 'stdio', label: t('settings.mcp.form.transportStdio') }, { value: 'streamableHttp', label: 'Streamable HTTP' }, { value: 'http', label: 'HTTP' }, { value: 'sse', label: 'SSE' }]} /></McpFormField>
        <McpFormField label={t('settings.mcp.json.saveTo')}><Select value={form.scope} disabled={Boolean(editing) || formBusy || !projectRoot} onChange={value => update('scope', value)} ariaLabel={t('settings.mcp.form.scopeAria')} options={scopeOptions} /></McpFormField>
        <McpFormField label={form.transportType === 'stdio' ? t('settings.mcp.form.command') : t('settings.mcp.form.url')} wide>
          <input className="ui-input" value={form.transportType === 'stdio' ? form.command : form.url} disabled={formBusy}
            onChange={event => update(form.transportType === 'stdio' ? 'command' : 'url', event.target.value)}
            placeholder={form.transportType === 'stdio' ? t('settings.mcp.form.commandPlaceholder') : 'https://example.com/mcp'} aria-label={form.transportType === 'stdio' ? t('settings.mcp.form.commandAria') : 'MCP URL'} />
        </McpFormField>
        {form.transportType === 'stdio' ? <McpFormField label={t('settings.mcp.form.args')} wide>
          <textarea className="ui-input mcp-form__code" value={form.args} disabled={formBusy} onChange={event => update('args', event.target.value)}
            placeholder={t('settings.mcp.form.argsPlaceholder')} aria-label={t('settings.mcp.form.argsAria')} rows={3} />
        </McpFormField> : null}
        <McpFormField label={t('settings.mcp.form.description')} wide><input className="ui-input" value={form.description} disabled={formBusy}
          onChange={event => update('description', event.target.value)} placeholder={t('settings.mcp.form.descriptionPlaceholder')} aria-label={t('settings.mcp.form.descriptionAria')} /></McpFormField>
        <SettingsDisclosure
          key={editing ?? '__new__'}
          title={t('settings.mcp.form.advancedTitle')}
          description={form.transportType === 'stdio' ? t('settings.mcp.form.advancedDescStdio') : t('settings.mcp.form.advancedDescHttp')}
          badge={hasAdvancedFields ? t('settings.mcp.form.configured') : undefined}
          defaultOpen={advancedDefaultOpen}
          className="mcp-form__advanced"
        >
          <McpFormField label={form.transportType === 'stdio' ? t('settings.mcp.form.envJson') : t('settings.mcp.form.headersJson')}>
            <textarea className="ui-input mcp-form__code" value={form.transportType === 'stdio' ? form.env : form.headers} disabled={formBusy}
              onChange={event => update(form.transportType === 'stdio' ? 'env' : 'headers', event.target.value)}
              aria-label={form.transportType === 'stdio' ? t('settings.mcp.form.envAria') : t('settings.mcp.form.headersAria')} rows={3} />
          </McpFormField>
          <McpFormField label={t('settings.mcp.form.disabledTools')}><input className="ui-input" value={form.disabledTools} disabled={formBusy}
            onChange={event => update('disabledTools', event.target.value)} placeholder={t('settings.mcp.form.disabledToolsPlaceholder')} aria-label={t('settings.mcp.form.disabledToolsAria')} /></McpFormField>
          <McpFormField label={t('settings.mcp.form.timeout')}><input className="ui-input" type="text" inputMode="numeric" value={form.timeoutMs} disabled={formBusy}
            onChange={event => update('timeoutMs', event.target.value)} placeholder={t('settings.mcp.form.timeoutPlaceholder')} aria-label={t('settings.mcp.form.timeoutAria')} /></McpFormField>
        </SettingsDisclosure>
        {error ? <div className="mcp-message is-error mcp-form__error" role="alert"><ErrorText message={error} fallback={t('settings.mcp.error.saveFailed')} /></div> : null}
      </form>
    </Dialog> : null}
    {secretTarget ? <Dialog title={t('settings.mcp.secret.dialogTitle', { name: secretTarget.serverName })} width={460} closeDisabled={secretBusy} onClose={() => setSecretTarget(null)}
      footer={<><button type="button" className="btn" disabled={secretBusy} onClick={() => setSecretTarget(null)}>{t('settings.mcp.dialog.cancel')}</button>
        <button type="button" className="btn btn--primary" disabled={secretBusy || !secretValue.trim()} onClick={() => void saveSecret()}>{secretBusy ? t('settings.mcp.dialog.saving') : t('settings.mcp.secret.saveButton')}</button></>}>
      <div className="mcp-form">
        <McpFormField label={t('settings.mcp.secret.keyLabel', { key: secretTarget.secretKey })} wide>
          <input className="ui-input" type="password" value={secretValue} disabled={secretBusy} onChange={event => setSecretValue(event.target.value)} placeholder={t('settings.mcp.secret.placeholder')} autoFocus />
        </McpFormField>
      </div>
    </Dialog> : null}
  </div>
}

function McpFormField({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }): JSX.Element {
  return <div className={'mcp-form__field' + (wide ? ' is-wide' : '')}><span>{label}</span>{children}</div>
}

interface McpTestResponse {
  toolCount: number
  tools?: McpTool[]
  resourceCount?: number
  promptCount?: number
  capabilities?: Record<string, unknown> | string[]
}

interface McpTestSummary {
  toolCount: number
  resourceCount?: number
  promptCount?: number
  capabilities: string[]
}

function normalizeMcpCapabilities(raw?: Record<string, unknown> | string[]): string[] {
  if (!raw) return []
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  }
  if (typeof raw === 'object') {
    return Object.entries(raw)
      .filter(([, value]) => Boolean(value))
      .map(([key]) => key)
  }
  return []
}

function McpServerRow({ server, busy, tools, testSummary, onToggle, onTest, onEdit, onRemove, onConfigureSecret, onToggleTool }: {
  server: McpServer; busy: boolean; tools?: McpTool[]; testSummary?: McpTestSummary
  onToggle: (value: boolean) => void; onTest: () => void; onEdit: () => void; onRemove: () => void; onConfigureSecret: () => void
  onToggleTool: (tool: McpTool, enabled: boolean) => void
}): JSX.Element {
  const t = useT()
  const [menuOpen, setMenuOpen] = useState(false)
  const menuTrigger = useRef<HTMLButtonElement>(null)
  const firstMenuItem = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!menuOpen || busy) return
    let frame = 0
    const focusItem = (): void => {
      const item = firstMenuItem.current
      if (!item || document.activeElement !== menuTrigger.current) return
      // Popovers are hidden during their first measurement frame.
      if (getComputedStyle(item).visibility === 'hidden' || !item.getClientRects().length) {
        frame = requestAnimationFrame(focusItem)
        return
      }
      item.focus({ preventScroll: true })
    }
    focusItem()
    return () => cancelAnimationFrame(frame)
  }, [menuOpen, busy])
  const name = server.name || server.id
  const runMenuAction = (action: () => void): void => {
    setMenuOpen(false)
    // The menu item disappears; dialogs must return focus to the persistent row action.
    menuTrigger.current?.focus({ preventScroll: true })
    action()
  }
  const isPluginManaged = Boolean(server.managedByPluginId)
  return <article className="mcp-server" aria-label={name}>
    <div className="mcp-server__row">
      <span className="mcp-server__icon" aria-hidden="true"><Icon name={server.transportType === 'stdio' ? 'terminal' : 'cloud-upload-outline'} size={18} /></span>
      <div className="mcp-server__copy">
        <h3 title={server.id}>{name}</h3>
        <div className="mcp-server__metadata"><span>{server.transportType}</span><span>{server.scope === 'global' ? t('settings.mcp.scope.global') : t('settings.mcp.scope.project')}</span><span>{server.authStatus === 'needs_auth' ? t('settings.mcp.status.needsAuth') : server.enabled === false ? t('settings.mcp.status.disabled') : t('settings.mcp.status.enabled')}</span>{server.isBuiltIn ? <span>{t('settings.mcp.status.builtIn')}</span> : null}{isPluginManaged ? <span>{t('settings.mcp.status.managedByPlugin', { pluginId: server.managedByPluginId ?? '' })}</span> : null}{typeof testSummary?.resourceCount === 'number' ? <span className="mcp-server__badge">{t('settings.mcp.badge.resources', { count: testSummary.resourceCount })}</span> : null}{typeof testSummary?.promptCount === 'number' ? <span className="mcp-server__badge">{t('settings.mcp.badge.prompts', { count: testSummary.promptCount })}</span> : null}{testSummary?.capabilities.map(cap => <span key={cap} className="mcp-server__badge mcp-server__badge--cap">{cap}</span>)}</div>
        {server.description ? <p>{server.description}</p> : null}
      </div>
      <div className="mcp-server__actions">
        {isPluginManaged ? (
          <button type="button" className={`btn${server.authStatus === 'needs_auth' ? ' btn--primary' : ''}`} disabled={busy} onClick={onConfigureSecret}>{server.authStatus === 'needs_auth' ? t('settings.mcp.action.configureSecret') : t('settings.mcp.action.updateSecret')}</button>
        ) : <>
          <button type="button" className="btn" disabled={busy} onClick={onTest}>{t('settings.mcp.action.test')}</button>
          <Toggle checked={server.enabled !== false} onChange={onToggle} label={t('settings.mcp.toggleAria', { name })} disabled={busy || server.isBuiltIn === true} />
          <Popover open={menuOpen} onOpenChange={setMenuOpen} disabled={busy} align="end" width={220} label={t('settings.mcp.menuActionsAria', { name })} panelClassName="mcp-server-menu"
            trigger={({ open }) => <button ref={menuTrigger} type="button" className="mcp-icon-button" aria-label={t('settings.mcp.moreActionsAria', { name })} title={t('settings.mcp.moreActions')} aria-expanded={open} disabled={busy}><Icon name="dots-horizontal" size={17} /></button>}>
            <div className="mcp-server-menu__actions">
              <button ref={firstMenuItem} type="button" onClick={() => runMenuAction(onEdit)}><Icon name="pencil" size={14} />{t('settings.mcp.action.edit')}</button>
              <button type="button" className="is-danger" disabled={server.isBuiltIn === true} onClick={() => runMenuAction(onRemove)}><Icon name="trash" size={14} />{t('settings.mcp.action.delete')}</button>
            </div>
          </Popover>
        </>}
      </div>
    </div>
    {tools ? <details className="mcp-server__tools">
      <summary><Icon name="chevron-right" size={12} /><span>{t('settings.mcp.tools.count', { count: tools.length })}</span><span>{t('settings.mcp.tools.connected')}</span></summary>
      <div className="mcp-tool-list">
        {tools.length ? tools.map(tool => {
          const normalizeSegment = (value: string): string => value.replace(/[^a-zA-Z0-9_-]/g, '_')
          const prefix = 'mcp_' + normalizeSegment(server.id) + '_'
          const definitionName = tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name
          const label = mcpToolDisplayName(server.id, tool.name)
          const isDisabled = Boolean(server.disabledTools?.some(item => item === definitionName || normalizeSegment(item) === definitionName))
          return <div className="mcp-tool" key={tool.name}>
            <div><strong title={definitionName}>{label}</strong>{tool.description ? <p title={tool.description}>{compactMcpToolDescription(tool.description)}</p> : null}</div>
            <Toggle checked={!isDisabled} onChange={value => onToggleTool(tool, value)} label={t('settings.mcp.toggleAria', { name: label })} disabled={busy} />
          </div>
        }) : <p className="mcp-tool-list__empty">{t('settings.mcp.tools.empty')}</p>}
      </div>
    </details> : null}
  </article>
}
