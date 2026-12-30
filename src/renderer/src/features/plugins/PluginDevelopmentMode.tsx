import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Icon } from '@renderer/ui/icons'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { Select } from '@renderer/ui/Select'
import { toast } from '@renderer/core/toast'
import { getEngineSource } from '@renderer/core/engine/source'
import { listMemorySessions, type MemorySessionOption } from '@renderer/core/engine/memory-records'
import { closePluginDevelopment, invokePluginDevelopment, notifyPluginSettingsChanged, openPluginDevelopment, refreshPluginDevelopment, subscribePluginDevelopmentEvents, type PluginDevelopmentOpenResult, type PluginDevelopmentSession, type PluginInvocation } from '@renderer/core/engine/plugins'
import { ExtensionWebview } from '@renderer/features/extensions/ExtensionPage'
import { NativeExtensionPage } from '@renderer/features/extensions/NativeExtensionPage'
import { getExtensionContext } from '@renderer/features/extensions/host'
import { extensionId, type ExtensionPage } from '@renderer/features/extensions/types'
import { PluginDevelopmentPermissions } from './PluginDevelopmentPermissions'
import { PluginSettingsForm } from './PluginSettingsForm'
import { openPluginBrowserPage } from '../browser/browser-store'

function resultText(value: unknown): string {
  try { return JSON.stringify(value, null, 2) }
  catch { return String(value) }
}

/** Source-directory sessions never enter the installed registry or replace a published plugin. */
export function PluginDevelopmentMode({ ready, onBack }: { ready: boolean; onBack: () => void }): JSX.Element {
  const t = useT()
  const source = getEngineSource(), mounted = useRef(true), operation = useRef(false)
  const activeSession = useRef<PluginDevelopmentSession | null>(null)
  const [path, setPath] = useState(''), [opened, setOpened] = useState<PluginDevelopmentOpenResult | null>(null)
  const [tool, setTool] = useState(''), [args, setArgs] = useState('{}')
  const [output, setOutput] = useState<PluginInvocation | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [permissionsBusy, setPermissionsBusy] = useState(false)
  const [sessions, setSessions] = useState<MemorySessionOption[]>([])
  const [sessionId, setSessionId] = useState(() => getExtensionContext().sessionId ?? '')
  const [sessionsError, setSessionsError] = useState('')
  const [watchError, setWatchError] = useState('')
  const [tab, setTab] = useState<'preview' | 'tools' | 'permissions'>('preview'), [pageId, setPageId] = useState('')
  const session = opened?.session, tools = session?.manifest.tools ?? []
  const current = useCallback(() => mounted.current && source === getEngineSource(), [source])
  useEffect(() => { mounted.current = true; return () => {
    mounted.current = false
    if (activeSession.current && source === getEngineSource()) void closePluginDevelopment(activeSession.current).catch(() => {})
  } }, [source])
  const accept = useCallback((value: PluginDevelopmentOpenResult, preserveOutput = false): void => {
    activeSession.current = value.session
    setOpened(value); setPath(value.session.path); setWatchError('')
    if (!preserveOutput) setOutput(null)
    setTool(previous => {
      const nextTool = value.session.manifest.tools.find(item => item.name === previous)?.name ?? value.session.manifest.tools[0]?.name ?? ''
      if (nextTool !== previous) {
        const example = value.examples?.find(item => item.tool === nextTool)
        setArgs(example ? JSON.stringify(example.args, null, 2) : '{}')
      }
      return nextTool
    })
    if (!value.application?.manifest.contributes?.pages?.length) setTab('tools')
  }, [])
  useEffect(() => {
    const devSessionId = session?.devSessionId
    if (!devSessionId || !ready) return
    return subscribePluginDevelopmentEvents(devSessionId, {
      onReloaded: value => {
        if (!current()) return
        accept(value, true)
        toast.info(t('plugins.devMode.toast.reloaded', { revision: value.session.revision }))
      },
      onSettingsChanged: event => {
        if (!current() || !activeSession.current) return
        notifyPluginSettingsChanged({
          pluginId: activeSession.current.manifest.id,
          settingsVersion: event.settingsVersion,
          changedKeys: event.changedKeys,
          hotReload: event.hotReload,
        })
      },
      onError: message => { if (current()) setWatchError(message) },
      onClosed: () => { if (current()) { activeSession.current = null; setOpened(null); setOutput(null) } },
    })
  }, [session?.devSessionId, ready, current, accept])
  const loadSessions = useCallback(async (): Promise<void> => {
    if (!ready) return
    try { const value = await listMemorySessions(); if (current()) { setSessions(value); setSessionsError('') } }
    catch (cause) { if (current()) setSessionsError(cause instanceof Error ? cause.message : String(cause)) }
  }, [current, ready])
  useEffect(() => { void loadSessions() }, [loadSessions])
  const currentTool = tools.find(item => item.name === tool) ?? tools[0]
  const pages = opened?.application?.manifest.contributes?.pages ?? []
  const page = pages.find(item => item.id === pageId) ?? pages[0]
  const context = useMemo(() => {
    const previous = getExtensionContext()
    return { sessionId: sessionId || null, workspacePath: sessionId === previous.sessionId ? previous.workspacePath : null, engineReady: ready }
  }, [source, ready, sessionId])
  const preview: ExtensionPage | undefined = useMemo(() => session && opened?.application && page ? {
    id: extensionId(session.manifest.id, page.id), localId: page.id, title: page.title, scope: page.scope ?? 'global',
    identity: { pluginId: session.manifest.id, revision: session.revision, hash: session.hash, source, instanceId: `${session.devSessionId}:${session.hash}` },
    application: opened.application, declaration: page
  } : undefined, [opened, page, session, source])
  const navigate = useCallback((id: string): void => setPageId(id.split(':').at(-1) ?? ''), [])
  const operate = async (action: () => Promise<void>): Promise<void> => {
    if (operation.current || !current()) return
    operation.current = true; setBusy(true); setError('')
    try { await action() } catch (cause) { if (current()) setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { operation.current = false; if (current()) setBusy(false) }
  }
  const pickDirectory = (): void => {
    void (async () => {
      try {
        const picked = await window.aether.fs.pickFolder()
        if (picked && current()) setPath(picked)
      } catch (cause) {
        if (current()) setError(cause instanceof Error ? cause.message : String(cause))
      }
    })()
  }
  const open = (): void => { void operate(async () => {
    const value = await openPluginDevelopment(path, { watch: true })
    if (current()) accept(value)
    else if (source === getEngineSource()) await closePluginDevelopment(value.session)
  }) }
  const refresh = (): void => { if (!session) return; void operate(async () => {
    setOutput(null)
    const value = await refreshPluginDevelopment(session)
    if (current()) { accept(value); toast.success(t('plugins.devMode.toast.refreshed')) }
  }) }
  const close = (): void => { if (!session) return; void operate(async () => {
    await closePluginDevelopment(session)
    if (current()) { activeSession.current = null; setOpened(null); setOutput(null); setTab('preview') }
  }) }
  const invoke = (): void => {
    if (!session || !currentTool) return
    void operate(async () => {
      setOutput(null)
      const parsed: unknown = JSON.parse(args)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(t('plugins.common.mustBeJsonObjectSentence'))
      const result = await invokePluginDevelopment(session, currentTool.name, parsed as Record<string, unknown>, context.sessionId)
      if (current()) setOutput(result)
    })
  }
  return <section className="work-plugins work-plugins--development" aria-label={t('plugins.devMode.aria')} aria-busy={busy || permissionsBusy}>
    <header className="work-plugins__heading work-plugins__heading--detail">
      <div className="work-plugins__title"><button type="button" className="btn btn--icon btn--ghost" aria-label={t('plugins.common.backToList')} title={t('plugins.common.backToList')} onClick={onBack}><Icon name="chevron-left" size={18} /></button><div><h1>{t('plugins.devMode.title')}</h1><p>{t('plugins.devMode.subtitle')}</p></div></div>
      {session ? <div className="work-plugins__actions">{preview?.declaration?.kind === 'webview' ? <button type="button" className="btn btn--icon btn--ghost" aria-label={t('plugins.devMode.openInBrowserAria')} title={t('plugins.devMode.openInBrowserTitle')} disabled={busy || permissionsBusy} onClick={() => { void operate(() => openPluginBrowserPage(preview, context, session)) }}><Icon name="globe" size={16} /></button> : null}<button type="button" className="btn btn--ghost" disabled={busy || permissionsBusy} onClick={close}>{t('plugins.devMode.switchProject')}</button><button type="button" className="btn btn--icon btn--ghost" aria-label={t('plugins.devMode.reloadAria')} title={t('plugins.devMode.reloadAria')} disabled={busy || permissionsBusy} onClick={refresh}><Icon name="refresh" size={16} /></button></div> : null}
    </header>
    {error ? <InlineNotice className="work-plugins__feedback is-error" tone="error" onDismiss={() => setError('')}>{error}</InlineNotice> : null}
    {watchError ? <InlineNotice className="work-plugins__feedback is-error" tone="error" onDismiss={() => setWatchError('')}>{t('plugins.devMode.watchError', { message: watchError })}</InlineNotice> : null}
    {busy ? <span className="sr-only" role="status">{t('plugins.devMode.busy')}</span> : null}
    {!ready ? <p className="work-plugins__empty" role="status">{t('plugins.devMode.needEngine')}</p> : !session ? <form className="work-plugins__surface work-plugins__development-source" onSubmit={event => { event.preventDefault(); open() }}>
      <label className="work-plugins__field"><span>{t('plugins.devMode.dirLabel')}</span><div className="work-plugins__actions"><input className="ui-input" aria-label={t('plugins.devMode.dirAria')} value={path} disabled={busy} placeholder="D:\plugins\my-plugin" onChange={event => setPath(event.target.value)} /><button type="button" className="btn" disabled={busy} onClick={pickDirectory}><Icon name="folder-outline" size={15} />{t('plugins.common.chooseDirectory')}</button></div></label>
      <p className="work-plugins__note">{t('plugins.devMode.dirNote')}</p>
      <button type="submit" className="btn btn--primary" disabled={busy || !path.trim()}><Icon name="play" size={15} />{t('plugins.devMode.openProject')}</button>
    </form> : <div className="work-plugins__surface work-plugins__development-workbench">
      <div className="work-plugins__development-bar"><div className="work-plugins__development-identity"><strong>{session.manifest.name}</strong><span title={session.path}>{session.path}</span></div><span className="work-plugins__development-revision" title={session.hash}>{t('plugins.devMode.revisionAutoWatch', { revision: session.revision })}</span></div>
      <div className="work-plugins__development-context"><Select ariaLabel={t('plugins.devMode.sessionSelectAria')} disabled={busy || permissionsBusy} value={sessionId} options={[{ value: '', label: t('plugins.devMode.unboundSession') }, ...sessions.map(item => ({ value: item.sessionId, label: item.title?.trim() || item.sessionId }))]} onChange={setSessionId} /><button className="btn btn--icon btn--ghost" type="button" aria-label={t('plugins.devMode.refreshSessionsAria')} title={t('plugins.devMode.refreshSessionsAria')} onClick={() => { void loadSessions() }} disabled={busy || permissionsBusy}><Icon name="refresh" size={14} /></button>{sessionsError ? <span role="alert"><ErrorText message={sessionsError} fallback={t('plugins.devMode.sessionsErrorFallback')} /></span> : null}</div>
      <div className="work-plugins__segments" role="tablist" aria-label={t('plugins.devMode.tabsAria')}>{pages.length ? <button type="button" role="tab" disabled={permissionsBusy} aria-selected={tab === 'preview'} onClick={() => setTab('preview')}>{t('plugins.devMode.tab.preview')}</button> : null}<button type="button" role="tab" disabled={permissionsBusy} aria-selected={tab === 'tools'} onClick={() => setTab('tools')}>{t('plugins.devMode.tab.tools')}</button><button type="button" role="tab" disabled={busy || permissionsBusy} aria-selected={tab === 'permissions'} onClick={() => setTab('permissions')}>{t('plugins.devMode.tab.permissions')}</button></div>
      {tab === 'permissions' ? <div className="work-plugins__development-run" role="tabpanel" aria-label={t('plugins.devMode.tab.permissions')}>{session.manifest.settingsSchema ? <PluginSettingsForm key={`dev-settings:${session.devSessionId}:${session.revision}`} pluginId={session.manifest.id} pluginName={session.manifest.name} devSessionId={session.devSessionId} /> : null}<PluginDevelopmentPermissions session={session} ready={ready} onBusyChange={setPermissionsBusy} onChanged={value => { activeSession.current = value; setOpened(previous => previous ? { ...previous, session: value } : null) }} /></div> : tab === 'preview' && preview && page ? <div className="work-plugins__development-preview" role="tabpanel" aria-label={t('plugins.devMode.tab.preview')}>
        {pages.length > 1 ? <Select ariaLabel={t('plugins.devMode.previewPageAria')} value={page.id} options={pages.map(item => ({ value: item.id, label: item.title }))} onChange={setPageId} /> : null}
        {page.kind === 'webview' ? <ExtensionWebview key={`${session.devSessionId}:${session.hash}:${page.id}:${sessionId}`} page={preview} context={context} onNavigate={navigate} development={session} /> : page.kind === 'native' ? <NativeExtensionPage key={`${session.devSessionId}:${session.hash}:${page.id}:${sessionId}`} page={preview} context={context} onNavigate={navigate} development={session} /> : <p className="work-plugins__note">{t('plugins.devMode.formPageNote')}</p>}
      </div> : <div className="work-plugins__development-run" role="tabpanel" aria-label={t('plugins.devMode.tab.tools')}>
        <label className="work-plugins__field"><span>{t('plugins.common.tool')}</span><Select ariaLabel={t('plugins.devMode.toolSelectAria')} value={currentTool?.name ?? ''} disabled={busy} options={tools.map(item => ({ value: item.name, label: item.name, description: item.description }))} onChange={value => { setTool(value); const example = opened?.examples?.find(item => item.tool === value); setArgs(example ? JSON.stringify(example.args, null, 2) : '{}'); setOutput(null) }} /></label>
        <label className="work-plugins__field"><span>{t('plugins.common.argsJson')}</span><textarea className="ui-input work-plugins__args" aria-label={t('plugins.devMode.argsAria')} value={args} disabled={busy} onChange={event => setArgs(event.target.value)} /></label>
        <button type="button" className="btn btn--primary" disabled={busy || !currentTool} onClick={invoke}><Icon name="play" size={15} />{t('plugins.devMode.runLocal')}</button>
        {output ? <div className="work-plugins__diagnostics" aria-label={t('plugins.devMode.diagnosticsAria')}>
          <div className="work-plugins__note">{t('plugins.devMode.duration', { duration: output.durationMs })}{output.artifacts.length ? t('plugins.devMode.artifactsCount', { count: output.artifacts.length }) : ''}{output.capabilityTrace?.length ? t('plugins.devMode.traceCount', { count: output.capabilityTrace.length }) : ''}</div>
          <pre className="work-plugins__result" aria-label={t('plugins.devMode.resultAria')}>{resultText(output.result)}{output.artifacts.length ? `\n\n${t('plugins.devMode.artifactsPrefix', { paths: output.artifacts.map(item => item.path).join(t('plugins.common.listSep')) })}` : ''}</pre>
          {output.stderr ? <details open><summary>{t(output.stderrTruncated ? 'plugins.devMode.stderrSummaryTruncated' : 'plugins.devMode.stderrSummary')}</summary><pre className="work-plugins__result" aria-label={t('plugins.devMode.stderrAria')}>{output.stderr}</pre></details> : null}
          {output.capabilityTrace?.length ? <details open><summary>{t('plugins.devMode.traceSummary', { count: output.capabilityTrace.length })}</summary><pre className="work-plugins__result" aria-label={t('plugins.devMode.traceAria')}>{output.capabilityTrace.map(item => `${item.ok ? '✓' : '✗'} ${item.capability}.${item.method} (${item.durationMs}ms)${item.error ? ` — ${item.error}` : ''}`).join('\n')}</pre></details> : null}
        </div> : null}
      </div>}
    </div>}
  </section>
}
