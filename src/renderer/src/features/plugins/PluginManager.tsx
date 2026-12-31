import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { request, requestOrThrow } from '@renderer/core/engine/client'
import { getEngineSource, isRemoteEngine } from '@renderer/core/engine/source'
import { exportPluginArchiveZip, getPluginTemplate, installPluginImport, listPluginTemplates, listPlugins, parsePluginDraft, pluginExampleArgs, pluginPath, type PluginRecord, type PluginImport, type PluginTemplate, type PluginTemplateSummary } from '@renderer/core/engine/plugins'
import { requestExtensionPage } from '../extensions/navigation'
import { notifyResourceCatalogueChanged, subscribeResourceCatalogueChanges } from '@renderer/core/engine/resource-catalogue'
import { toast } from '@renderer/core/toast'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Icon } from '@renderer/ui/icons'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { Select } from '@renderer/ui/Select'
import { SelectionCheckbox } from '@renderer/ui/SelectionCheckbox'
import { Toggle } from '../settings/SettingsGroup'
import { PluginRunner } from './PluginRunner'
import { PluginArchiveImport } from './PluginArchiveImport'
import { PluginDevelopmentMode } from './PluginDevelopmentMode'
import { PluginPermissions } from './PluginPermissions'
import { PluginSettingsForm } from './PluginSettingsForm'
import { PluginDiagnostics } from './PluginDiagnostics'
import { defaultImportPermissions, groupCapabilitiesByRisk, permissionLabelOf } from './plugin-permission-groups'
import './plugin-manager.css'

type Editor = { id?: string; revision?: number; template?: PluginTemplate; manifest: string; files: Record<string, string>; baseline: string; record?: PluginRecord }
type Tab = 'overview' | 'code' | 'test'
type ImportSource = 'github' | 'directory' | 'archive'
function importStatusLabel(status: string, t: ReturnType<typeof useT>): string {
  switch (status) {
    case 'preparing': return t('plugins.manager.importStatus.preparing')
    case 'prepared': return t('plugins.manager.importStatus.prepared')
    case 'installing': return t('plugins.manager.importStatus.installing')
    case 'installed': return t('plugins.manager.importStatus.installed')
    case 'failed': return t('plugins.manager.importStatus.failed')
    case 'cancelled': return t('plugins.manager.importStatus.cancelled')
    default: return status
  }
}
const fingerprint = (manifest: string, files: Record<string, string>): string => JSON.stringify([manifest, files])
const firstSource = (files: Record<string, string>): string => Object.keys(files).find(path => /\.(?:ts|mts|mjs)$/i.test(path)) ?? Object.keys(files)[0] ?? ''
const ROOT_MANIFEST = 'aether-plugin.json'

/** Plugin content stays on the selected engine; the renderer only edits text and invokes explicit actions. */
export function PluginManager({ ready, onCreateWithAI, menuRequest, requestRevision = 0 }: { ready: boolean; onCreateWithAI: () => void; menuRequest?: 'new-plugin' | 'import-plugin' | 'plugin-development'; requestRevision?: number }): JSX.Element {
  const t = useT()
  const source = getEngineSource(), mounted = useRef(true), generation = useRef(0)
  const [plugins, setPlugins] = useState<PluginRecord[]>([]), [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const loadedOnce = useRef(false)
  const togglingIds = useRef(new Set<string>())
  const showNotice = useCallback((message: string): void => { if (message) toast.success(message) }, [])
  const [editor, setEditor] = useState<Editor | null>(null), [tab, setTab] = useState<Tab>('overview'), [file, setFile] = useState('')
  const [application, setApplication] = useState<{ id: string; name: string; revision: number } | null>(null)
  const [development, setDevelopment] = useState(false)
  const [selectionMode, setSelectionMode] = useState<'delete' | 'permissions' | null>(null), [selection, setSelection] = useState<string[]>([])
  const deleting = useRef(false), catalogueDirty = useRef(false)
  const [templates, setTemplates] = useState<PluginTemplateSummary[]>([])
  const [testTool, setTestTool] = useState(''), [testArgs, setTestArgs] = useState('{}'), [testOutput, setTestOutput] = useState('')
  const [importing, setImporting] = useState(false), [importSource, setImportSource] = useState<ImportSource>('github')
  const [importUrl, setImportUrl] = useState(''), [importRef, setImportRef] = useState(''), [importSubdir, setImportSubdir] = useState('')
  const [importPreview, setImportPreview] = useState<PluginImport | null>(null)
  const [importFormat, setImportFormat] = useState<'native' | 'remark'>('native')
  const [importGrants, setImportGrants] = useState<string[]>([])
  const [importAutoInvoke, setImportAutoInvoke] = useState(false)
  const [importConfirmOrigin, setImportConfirmOrigin] = useState(false)
  const [studioMode, setStudioMode] = useState(false)
  const [editorCodeMode, setEditorCodeMode] = useState(false)
  const [showDiagnostics, setShowDiagnostics] = useState(false)
  const current = useCallback(() => mounted.current && source === getEngineSource(), [source])
  const updateBusy = useCallback((value: boolean): void => { if (current()) setBusy(value) }, [current])
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++ } }, [])
  const refresh = useCallback(async (preserveFeedback = false, silent = false): Promise<void> => {
    if (!ready) { setLoading(false); return }
    const epoch = ++generation.current
    if (!silent && !loadedOnce.current) setLoading(true)
    if (!preserveFeedback) setError('')
    try {
      const result = await listPlugins()
      if (current() && epoch === generation.current) {
        loadedOnce.current = true
        setPlugins(result)
      }
    }
    catch (cause) { if (current() && epoch === generation.current) setError(previous => [preserveFeedback ? previous : '', cause instanceof Error ? cause.message : String(cause)].filter(Boolean).join(' ')) }
    finally { if (current() && epoch === generation.current) setLoading(false) }
  }, [ready, current])
  useEffect(() => { loadedOnce.current = false; void refresh() }, [refresh])
  useEffect(() => subscribeResourceCatalogueChanges(['plugin'], () => { if (deleting.current) catalogueDirty.current = true; else void refresh(true, true) }), [refresh])
  useEffect(() => { setSelection(ids => ids.filter(id => plugins.some(plugin => plugin.id === id))) }, [plugins])
  const endSelection = (): void => { setSelectionMode(null); setSelection([]) }
  const toggleSelection = (id: string): void => setSelection(ids => ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id])
  const changed = editor && fingerprint(editor.manifest, editor.files) !== editor.baseline
  const leave = async (): Promise<boolean> => !changed || await confirmDialog({ title: t('plugins.manager.confirm.discardTitle'), body: t('plugins.manager.confirm.discardBody'), confirmText: t('plugins.manager.confirm.discardAction'), danger: true })
  const open = async (plugin?: PluginRecord): Promise<void> => {
    if (busy || !await leave() || !current()) return
    setBusy(true); setError('')
    try {
      const record = plugin ? (await requestOrThrow<{ plugin: PluginRecord }>({ method: 'GET', path: pluginPath(plugin.id) })).plugin : undefined
      let template: PluginTemplate | undefined
      if (!record) {
        const options = await listPluginTemplates()
        template = await getPluginTemplate(options.find(item => item.id === 'native-dashboard')?.id ?? options.find(item => item.id === 'json-tool')?.id ?? options[0].id)
        if (current()) setTemplates(options)
      }
      if (!current()) return
      const value = record ?? template!, manifest = JSON.stringify(value.manifest, null, 2), files = value.files ?? {}
      setEditor({ id: record?.id, revision: record?.revision, record, template, manifest, files, baseline: fingerprint(manifest, files) })
      setEditorCodeMode(!record || studioMode)
      endSelection()
      setApplication(null)
      const tool = value.manifest.tools[0]?.name ?? ''
      setFile(firstSource(files) || ROOT_MANIFEST); setTab('overview'); setTestTool(tool); setTestOutput(''); setTestArgs(pluginExampleArgs(files, tool)); setImporting(false)
    } catch (cause) { if (current()) setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { if (current()) setBusy(false) }
  }
  // A completed engine mutation still changes global contributions after this page unmounts.
  const announce = (action: string, id: string): void => notifyResourceCatalogueChanged({ kind: 'plugin', action, id }, source)
  const refreshAll = (): void => { if (current()) announce('refresh', '*') }
  const permissionsUpdated = (plugin: PluginRecord): void => {
    announce('permissions', plugin.id)
    if (!current()) return
    setPlugins(values => values.map(value => value.id === plugin.id ? plugin : value))
    setEditor(value => value?.id === plugin.id ? { ...value, record: plugin } : value)
  }
  const launch = (plugin: PluginRecord): void => {
    if (busy || !current()) return
    if (!plugin.enabled || !plugin.publishedRevision) { void open(plugin); return }
    const primaryCustomPage = plugin.manifest?.contributes?.pages?.find(page => page.kind === 'native' || page.kind === 'webview')
    if (primaryCustomPage) {
      endSelection()
      requestExtensionPage(`plugin:${plugin.id}:${primaryCustomPage.id}`)
      return
    }
    endSelection(); setApplication({ id: plugin.id, name: plugin.name, revision: plugin.publishedRevision }); setEditor(null); setError('')
  }
  useEffect(() => {
    if (!menuRequest || !ready || busy) return
    if (menuRequest === 'new-plugin') void open()
    else if (menuRequest === 'import-plugin') setImporting(true)
    else if (isRemoteEngine()) showNotice(t('plugins.manager.notice.devLocalOnly'))
    else setDevelopment(true)
  }, [menuRequest, ready, requestRevision])
  const run = async (action: () => Promise<void>): Promise<void> => {
    if (busy || !current()) return
    setBusy(true); setError('')
    try { await action() } catch (cause) { if (current()) setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { if (current()) setBusy(false) }
  }
  const changeTemplate = async (id: string): Promise<void> => {
    if (busy || editor?.id || editor?.template?.id === id || !await leave() || !current()) return
    await run(async () => {
      const template = await getPluginTemplate(id)
      if (!current()) return
      const manifest = JSON.stringify(template.manifest, null, 2), files = template.files
      setEditor({ template, manifest, files, baseline: fingerprint(manifest, files) })
      const tool = template.manifest.tools[0]?.name ?? ''
      setFile(firstSource(files)); setTestTool(tool); setTestOutput(''); setTestArgs(pluginExampleArgs(files, tool))
    })
  }
  const exportArchive = async (): Promise<void> => {
    if (!editor?.id || changed) throw new Error(t('plugins.manager.error.saveBeforeExport'))
    const archive = await exportPluginArchiveZip(editor.id, editor.revision)
    if (!current()) return
    const bytes = Uint8Array.from(atob(archive.base64), character => character.charCodeAt(0))
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' })), anchor = document.createElement('a')
    anchor.href = url; anchor.download = archive.fileName.replace(/[/\\]/g, '_'); anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    showNotice(t('plugins.manager.notice.exported', { revision: archive.revision }))
  }
  const save = async (): Promise<void> => {
    if (!editor) return
    const payload = parsePluginDraft(editor.manifest, editor.files)
    const response = await requestOrThrow<{ plugin: PluginRecord }>({ method: editor.id ? 'PUT' : 'POST', path: editor.id ? pluginPath(editor.id) : '/plugins',
      body: { ...payload, ...(editor.id ? { expectedRevision: editor.revision } : {}) } })
    announce(editor.id ? 'update' : 'create', response.plugin.id)
    if (!current()) return
    const record = response.plugin, manifest = JSON.stringify(record.manifest, null, 2), files = record.files ?? payload.files
    setEditor({ id: record.id, revision: record.revision, record, manifest, files, baseline: fingerprint(manifest, files) })
    showNotice(t('plugins.manager.notice.draftSaved'))
  }
  const publishNotice = (plugin: PluginRecord): string =>
    t(plugin.manifest.tools.length ? 'plugins.manager.notice.publishedWithTools' : 'plugins.manager.notice.published', { name: plugin.name, version: plugin.manifest.version })
  const publish = async (): Promise<void> => {
    if (!editor?.id || changed) throw new Error(t('plugins.manager.error.saveBeforePublish'))
    const { plugin } = await requestOrThrow<{ plugin: PluginRecord }>({ method: 'POST', path: `${pluginPath(editor.id)}/publish`, body: { expectedRevision: editor.revision } })
    announce('publish', plugin.id)
    if (!current()) return
    setEditor(value => value ? { ...value, record: plugin, revision: plugin.revision } : value)
    showNotice(publishNotice(plugin))
  }
  const publishPlugin = (plugin: PluginRecord): void => { void run(async () => {
    const { plugin: updated } = await requestOrThrow<{ plugin: PluginRecord }>({
      method: 'POST',
      path: `${pluginPath(plugin.id)}/publish`,
      body: { expectedRevision: plugin.revision },
    })
    announce('publish', updated.id)
    if (current()) {
      setPlugins(values => values.map(item => item.id === updated.id ? { ...item, ...updated } : item))
      setEditor(value => value?.id === updated.id ? { ...value, record: updated, revision: updated.revision } : value)
      showNotice(publishNotice(updated))
    }
  }) }
  const toggle = (plugin: PluginRecord, enabled: boolean): void => {
    if (togglingIds.current.has(plugin.id) || !current()) return
    togglingIds.current.add(plugin.id)
    setError('')
    // Optimistically flip switch & status dot immediately to avoid full-page busy flash and layout jump.
    const previousEnabled = plugin.enabled
    setPlugins(values => values.map(item => item.id === plugin.id ? { ...item, enabled } : item))
    setEditor(value => value?.id === plugin.id && value.record ? { ...value, record: { ...value.record, enabled } } : value)
    void (async () => {
      try {
        const response = await requestOrThrow<{ plugin?: PluginRecord }>({ method: 'PATCH', path: pluginPath(plugin.id), body: { enabled } })
        const updated = response?.plugin ?? { ...plugin, enabled }
        announce('set_enabled', plugin.id)
        if (current()) {
          setPlugins(values => values.map(item => item.id === plugin.id ? { ...item, ...updated } : item))
          setEditor(value => value?.id === plugin.id && value.record ? { ...value, record: { ...value.record, ...updated } } : value)
        }
      } catch (cause) {
        if (current()) {
          setPlugins(values => values.map(item => item.id === plugin.id ? { ...item, enabled: previousEnabled } : item))
          setEditor(value => value?.id === plugin.id && value.record ? { ...value, record: { ...value.record, enabled: previousEnabled } } : value)
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      } finally {
        togglingIds.current.delete(plugin.id)
      }
    })()
  }
  const remove = async (plugin: PluginRecord): Promise<void> => {
    if (!await confirmDialog({ title: t('plugins.common.deletePlugin'), body: t('plugins.manager.confirm.deleteBody', { name: plugin.name }), confirmText: t('plugins.common.delete'), danger: true }) || !current()) return
    await run(async () => { await requestOrThrow({ method: 'DELETE', path: pluginPath(plugin.id) }); announce('delete', plugin.id); if (current()) { if (editor?.id === plugin.id) setEditor(null); showNotice(t('plugins.manager.notice.deleted')) } })
  }
  const removeSelected = async (): Promise<void> => {
    const targets = plugins.filter(plugin => selection.includes(plugin.id))
    if (busy || deleting.current || !targets.length || !current()) return
    deleting.current = true
    setBusy(true)
    try {
      const names = targets.slice(0, 5).map(plugin => `「${plugin.name}」`).join(t('plugins.common.listSep'))
      if (!await confirmDialog({ title: t('plugins.manager.confirm.deleteSelectedTitle', { count: targets.length }), body: targets.length > 5 ? t('plugins.manager.confirm.deleteSelectedBodyMore', { names, count: targets.length }) : t('plugins.manager.confirm.deleteSelectedBody', { names }), confirmText: t('plugins.common.delete'), danger: true }) || !current()) return
      setError('')
      // Older catalogue responses must not put deleted rows back. Our own
      // receipts refresh other surfaces; this list reconciles once at the end.
      generation.current++
      setLoading(false)
      const failed: string[] = []
      let removed = 0
      for (const plugin of targets) {
        if (!current()) return
        try {
          await requestOrThrow({ method: 'DELETE', path: pluginPath(plugin.id), body: { expectedRevision: plugin.revision } })
          announce('delete', plugin.id)
          if (!current()) return
          removed++
          setPlugins(values => values.filter(value => value.id !== plugin.id))
          setSelection(ids => ids.filter(id => id !== plugin.id))
        } catch (cause) {
          if (!current()) return
          failed.push(t('plugins.manager.error.deleteFailedItem', { name: plugin.name, message: cause instanceof Error ? cause.message : String(cause) }))
        }
      }
      catalogueDirty.current = false
      await refresh()
      if (!current()) return
      if (failed.length) setError(previous => [t('plugins.manager.error.deleteSelectedPartial', { removed, failed: failed.length, details: failed.join(t('plugins.common.semicolon')) }), previous].filter(Boolean).join(' '))
      else { endSelection(); showNotice(t('plugins.manager.notice.deletedSelected', { count: removed })) }
    } finally {
      deleting.current = false
      if (current()) {
        setBusy(false)
        if (catalogueDirty.current) { catalogueDirty.current = false; void refresh(true) }
      }
    }
  }
  const patchManifest = (key: string, value: string): void => {
    setEditor(previous => {
      if (!previous) return previous
      try { const manifest = JSON.parse(previous.manifest) as Record<string, unknown>; return { ...previous, manifest: JSON.stringify({ ...manifest, [key]: value }, null, 2) } }
      catch { return previous }
    })
  }
  const syncImportSelection = (preview: PluginImport | null): void => {
    setImportPreview(preview)
    setImportConfirmOrigin(false)
    setImportAutoInvoke(false)
    if (!preview?.manifest) { setImportGrants([]); return }
    const requested = preview.manifest.permissions?.requested ?? []
    if (preview.upgradeInfo?.sameOrigin) {
      setImportGrants([...new Set([...preview.upgradeInfo.diff.retained, ...defaultImportPermissions(preview.upgradeInfo.diff.added)])])
    } else {
      setImportGrants(defaultImportPermissions(requested))
    }
  }
  const pickImportFolder = async (): Promise<void> => {
    const picked = await window.aether.fs.pickFolder()
    if (picked && current()) {
      setImportUrl(picked)
      syncImportSelection(null)
    }
  }
  const previewImport = async (): Promise<void> => {
    if (!current()) return
    const response = await request<{ import: PluginImport }>({ method: 'POST', path: '/plugins/imports/preview', body: { source: importSource, format: importFormat,
      ...(importSource === 'github' ? { url: importUrl, ...(importRef ? { ref: importRef } : {}), ...(importSubdir ? { subdir: importSubdir } : {}) } : {}),
      ...(importSource === 'directory' ? { path: importUrl } : {}) } })
    if (current() && response.data?.import) syncImportSelection(response.data.import)
    if (!response.ok) {
      // A failed import still has a durable job receipt. Keep it visible in the
      // preview card so the user can refresh or retry without a duplicate banner.
      if (response.data?.import) return
      throw new Error(response.message || t('plugins.manager.error.previewFailed'))
    }
  }
  const install = async (mode: 'enable' | 'draft' = 'enable'): Promise<void> => {
    if (!importPreview) return
    const isUpgrade = Boolean(importPreview.upgradeInfo)
    const plugin = await installPluginImport(importPreview.jobId, {
      mode,
      ...(mode === 'enable' ? { grantedPermissions: importGrants, allowAiAutoInvoke: importAutoInvoke } : {}),
      ...(isUpgrade ? { allowUpgrade: true } : {}),
      ...(importConfirmOrigin ? { confirmOriginChange: true } : {}),
    })
    announce('import_install', plugin.id)
    if (current()) {
      setImporting(false)
      syncImportSelection(null)
      showNotice(mode === 'enable'
        ? t(isUpgrade ? 'plugins.manager.notice.upgradedEnabled' : 'plugins.manager.notice.installedEnabled', { name: plugin.name })
        : t('plugins.manager.notice.importedDraft', { name: plugin.name }))
    }
  }
  let manifest: Record<string, unknown> | null = null
  try { const parsed: unknown = editor ? JSON.parse(editor.manifest) : null; if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) manifest = parsed as Record<string, unknown> } catch { /* Preserve invalid editor JSON. */ }
  const tools = Array.isArray(manifest?.tools) ? manifest.tools.filter((tool): tool is { name: string; entry?: string } => Boolean(tool && typeof tool === 'object' && typeof tool.name === 'string')) : []
  const filtered = plugins.filter(plugin => `${plugin.name} ${plugin.description} ${plugin.id}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
  const selectedPlugins = plugins.filter(plugin => selection.includes(plugin.id))
  const selectedVisible = filtered.filter(plugin => selection.includes(plugin.id)).length
  const toggleAll = (): void => setSelection(ids => selectedVisible === filtered.length ? ids.filter(id => !filtered.some(plugin => plugin.id === id)) : [...new Set([...ids, ...filtered.map(plugin => plugin.id)])])
  if (development) return <PluginDevelopmentMode ready={ready} onBack={() => setDevelopment(false)} />
  if (application) return <PluginRunner key={`${source}:${application.id}:${application.revision}`} {...application} onBack={() => setApplication(null)} onEdit={() => { const plugin = plugins.find(item => item.id === application.id); if (plugin) void open(plugin) }} />
  return <section className="work-plugins" aria-label={t('plugins.manager.aria')}>
    <header className={`work-plugins__heading${editor || importing ? ' work-plugins__heading--detail' : ''}`}>
      <div className="work-plugins__title">{editor || importing ? <button type="button" className="btn btn--ghost" aria-label={t('plugins.common.backToList')} disabled={busy} onClick={() => { void (async () => { if (await leave() && current()) { setEditor(null); setEditorCodeMode(false); setImporting(false); setError('') } })() }}><Icon name="chevron-left" size={18} /></button> : null}
        <div><h1>{importing ? t('plugins.common.importPlugin') : editor ? editor.id ? (editorCodeMode ? t('plugins.manager.heading.editWithName', { name: editor.record?.name ?? editor.id }) : `${editor.record?.name ?? editor.id}`) : t('plugins.common.newPlugin') : t('plugins.manager.heading.plugins')}</h1><p>{importing ? t('plugins.manager.subtitle.import') : editor && editor.id && !editorCodeMode ? (editor.record?.description ?? t('plugins.manager.subtitle.manageSingle')) : t('plugins.manager.subtitle.default')}</p></div></div>
      {!editor && !importing ? <div className="work-plugins__actions">
        <button type="button" className="btn btn--primary" disabled={!ready || busy} onClick={() => { setImporting(true); syncImportSelection(null); setImportUrl(''); setImportRef(''); setImportSubdir(''); setError('') }}>{t('plugins.common.importPlugin')}</button>
        <button type="button" className="btn btn--ghost" aria-pressed={studioMode} disabled={!ready || busy} onClick={() => setStudioMode(value => !value)}><Icon name="file-edit-outline" size={16} />{t(studioMode ? 'plugins.manager.action.collapseStudio' : 'plugins.manager.action.studio')}</button>
        {studioMode ? <>
          <button type="button" className="btn btn--ghost" disabled={!ready || busy} onClick={onCreateWithAI}><Icon name="model" size={16} />{t('plugins.manager.action.createWithAi')}</button>
          {!isRemoteEngine() ? <button type="button" className="btn btn--ghost" disabled={!ready || busy} onClick={() => setDevelopment(true)}><Icon name="file" size={16} />{t('plugins.manager.action.devMode')}</button> : null}
          <button type="button" className="btn btn--ghost" aria-pressed={showDiagnostics} disabled={!ready || busy} onClick={() => setShowDiagnostics(v => !v)}><Icon name="activity" size={16} />{t(showDiagnostics ? 'plugins.manager.action.hideDiagnostics' : 'plugins.manager.action.diagnostics')}</button>
          <button type="button" className="btn" disabled={!ready || busy} onClick={() => { void open() }}><Icon name="plus" size={16} />{t('plugins.common.newPlugin')}</button>
        </> : null}
      </div> : null}
    </header>
    {error ? <InlineNotice className="work-plugins__feedback is-error" tone="error" onDismiss={() => setError('')}>{error}</InlineNotice> : null}
    {ready && studioMode && showDiagnostics && !editor && !importing ? <PluginDiagnostics ready={ready} /> : null}
    {!ready ? <p className="work-plugins__empty" role="status">{t('plugins.manager.needEngine')}</p> : importing ? <div className="work-plugins__import work-plugins__surface">
      <div className="work-plugins__segments" role="tablist" aria-label={t('plugins.manager.import.sourceAria')}>{(['github', 'directory', 'archive'] as const).map(value => <button key={value} type="button" role="tab" aria-selected={importSource === value} disabled={busy} onClick={() => { setImportSource(value); setImportPreview(null); setImportUrl(''); setImportRef(''); setImportSubdir('') }}>{value === 'github' ? t('plugins.manager.import.source.github') : value === 'directory' ? t('plugins.manager.import.source.directory') : t('plugins.manager.import.source.archive')}</button>)}</div>
      <label className="work-plugins__field"><span>{t('plugins.manager.import.formatLabel')}</span><Select ariaLabel={t('plugins.manager.import.formatLabel')} value={importFormat} disabled={busy} options={[{ value: 'native', label: t('plugins.manager.import.format.native') }, { value: 'remark', label: t('plugins.manager.import.format.remark') }]} onChange={value => { setImportFormat(value as 'native' | 'remark'); setImportPreview(null) }} /></label><p className="work-plugins__note">{t(importFormat === 'native' ? 'plugins.manager.import.formatNote.native' : 'plugins.manager.import.formatNote.remark')}</p>
      {importSource === 'archive' ? <PluginArchiveImport key={importFormat} format={importFormat} plugins={plugins} onBusyChange={updateBusy} onInstalled={plugin => { announce('import_install', plugin.id); if (current()) showNotice(t('plugins.manager.notice.installedSimple', { name: plugin.name })) }} onDone={() => { if (current()) { setBusy(false); setImporting(false) } }} />
        : <label className="work-plugins__field"><span>{t(importSource === 'github' ? 'plugins.manager.import.repoUrl' : 'plugins.manager.import.localDir')}</span><div className="work-plugins__path-row"><input className="ui-input" value={importUrl} disabled={busy} placeholder={importSource === 'github' ? 'https://github.com/owner/repository' : 'D:\\plugins\\my-plugin'} onChange={event => { setImportUrl(event.target.value); syncImportSelection(null) }} />{importSource === 'directory' && !isRemoteEngine() ? <button type="button" className="btn" disabled={busy} onClick={() => { void pickImportFolder() }}>{t('plugins.common.chooseDirectory')}</button> : null}</div></label>}
      {importSource === 'github' ? <div className="work-plugins__two"><label className="work-plugins__field"><span>{t('plugins.manager.import.branchOrRef')} <small>{t('plugins.common.optional')}</small></span><input className="ui-input" value={importRef} disabled={busy} onChange={event => { setImportRef(event.target.value); syncImportSelection(null) }} /></label><label className="work-plugins__field"><span>{t('plugins.manager.import.subdir')} <small>{t('plugins.common.optional')}</small></span><input className="ui-input" value={importSubdir} disabled={busy} onChange={event => { setImportSubdir(event.target.value); syncImportSelection(null) }} /></label></div> : null}
      {importSource !== 'archive' ? <button type="button" className="btn" disabled={busy || !importUrl.trim()} onClick={() => { void run(previewImport) }}>{t(busy ? 'plugins.manager.import.reading' : 'plugins.common.previewPlugin')}</button> : null}
      {importSource !== 'archive' && importPreview ? <div className="work-plugins__preview">
        <div className="work-plugins__preview-heading"><span className="work-plugins__preview-icon"><Icon name="puzzle" size={19} /></span><div><h2>{importPreview.manifest?.name ?? t('plugins.manager.import.previewFallbackTitle')}</h2><p>{importPreview.manifest?.description}</p></div></div>
        <dl><dt>{t('plugins.common.version')}</dt><dd>{importPreview.upgradeInfo ? `v${importPreview.upgradeInfo.existingVersion} → v${importPreview.manifest?.version ?? '—'}` : (importPreview.manifest?.version ?? '—')}</dd><dt>{t('plugins.common.tools')}</dt><dd>{importPreview.manifest?.tools?.map(tool => tool.name).join(t('plugins.common.listSep')) || '—'}</dd><dt>{t('plugins.common.status')}</dt><dd><span className={`work-plugins__status work-plugins__status--${importPreview.status}`}>{importStatusLabel(importPreview.status, t)}</span><button type="button" className="btn btn--icon btn--ghost" aria-label={t('plugins.manager.import.refreshAria')} title={t('plugins.manager.import.refreshAria')} disabled={busy} onClick={() => { void run(async () => { const response = await requestOrThrow<{ import: PluginImport }>({ method: 'GET', path: `/plugins/imports/${encodeURIComponent(importPreview.jobId)}` }); if (current()) syncImportSelection(response.import) }) }}><Icon name="refresh" size={16} /></button></dd></dl>
        {importPreview.upgradeInfo ? <div className={`work-plugins__upgrade-box${importPreview.upgradeInfo.sameOrigin ? '' : ' is-foreign'}`}>
          <strong>{t(importPreview.upgradeInfo.sameOrigin ? 'plugins.manager.import.upgrade.sameOriginTitle' : 'plugins.manager.import.upgrade.foreignOriginTitle')}</strong>
          <p>{t(importPreview.upgradeInfo.sameOrigin ? 'plugins.manager.import.upgrade.sameOriginDesc' : 'plugins.manager.import.upgrade.foreignOriginDesc')}</p>
          <div className="work-plugins__diff-row">
            {importPreview.upgradeInfo.diff.retained.length ? <span className="work-plugins__diff-tag">{t('plugins.manager.import.upgrade.retained', { count: importPreview.upgradeInfo.diff.retained.length })}</span> : null}
            {importPreview.upgradeInfo.diff.added.length ? <span className="work-plugins__diff-tag is-added">{t('plugins.manager.import.upgrade.added', { count: importPreview.upgradeInfo.diff.added.length })}</span> : null}
            {importPreview.upgradeInfo.diff.removed.length ? <span className="work-plugins__diff-tag is-removed">{t('plugins.manager.import.upgrade.removed', { count: importPreview.upgradeInfo.diff.removed.length })}</span> : null}
          </div>
          {!importPreview.upgradeInfo.sameOrigin ? <label className="work-plugins__confirm-origin"><input type="checkbox" checked={importConfirmOrigin} disabled={busy} onChange={event => setImportConfirmOrigin(event.target.checked)} /><span>{t('plugins.manager.import.upgrade.confirmForeign')}</span></label> : null}
        </div> : null}
        {importPreview.manifest?.permissions?.requested?.length ? <div className="work-plugins__perm-groups">
          <h3>{t('plugins.manager.import.permissionsHeading')}</h3>
          {groupCapabilitiesByRisk(importPreview.manifest.permissions.requested).map(({ bucket, items }) => <div key={bucket.id} className={`work-plugins__perm-bucket work-plugins__perm-bucket--${bucket.tone}`}>
            <div className="work-plugins__perm-bucket-head"><strong>{bucket.title}</strong><span>{bucket.description}</span></div>
            <div className="work-plugins__perm-items">{items.map(cap => {
              const info = permissionLabelOf(cap)
              const checked = importGrants.includes(cap)
              const isAdded = importPreview.upgradeInfo?.diff.added.includes(cap)
              return <label key={cap} className="work-plugins__perm-item"><input type="checkbox" checked={checked} disabled={busy} onChange={event => setImportGrants(prev => event.target.checked ? [...new Set([...prev, cap])] : prev.filter(id => id !== cap))} /><span><strong>{info.title}{isAdded ? t('plugins.manager.import.permissionAddedSuffix') : ''}</strong><small>{info.summary}</small></span></label>
            })}</div>
          </div>)}
        </div> : null}
        {importPreview.manifest ? <label className="work-plugins__auto-invoke"><input type="checkbox" checked={importAutoInvoke} disabled={busy} onChange={event => setImportAutoInvoke(event.target.checked)} /><span>{t('plugins.manager.import.autoInvoke')}</span></label> : null}
        {importPreview.error ? <p className="work-plugins__inline-error" role="alert"><ErrorText message={importPreview.error} fallback={t('plugins.manager.import.errorFallback')} /></p> : null}
        {importPreview.requirements ? <details><summary>{t('plugins.manager.import.requirements')}</summary><pre>{JSON.stringify(importPreview.requirements, null, 2)}</pre></details> : null}
        <div className="work-plugins__preview-actions">
          <button type="button" className="btn btn--primary" disabled={busy || !importPreview.manifest || Boolean(importPreview.upgradeInfo && !importPreview.upgradeInfo.sameOrigin && !importConfirmOrigin) || (importPreview.status !== 'prepared' && !(importPreview.status === 'failed' && importPreview.failureStage === 'install'))} onClick={() => { void run(() => install('enable')) }}>{t(importPreview.upgradeInfo ? 'plugins.common.upgradeAndEnable' : 'plugins.common.installAndEnable')}</button>
          <button type="button" className="btn btn--ghost" disabled={busy || !importPreview.manifest || Boolean(importPreview.upgradeInfo && !importPreview.upgradeInfo.sameOrigin && !importConfirmOrigin) || (importPreview.status !== 'prepared' && !(importPreview.status === 'failed' && importPreview.failureStage === 'install'))} onClick={() => { void run(() => install('draft')) }}>{t('plugins.common.saveAsDraft')}</button>
        </div>
      </div> : null}
    </div> : editor ? !editorCodeMode && editor.record ? (
      <div className="work-plugins__editor-shell">
        <div className="work-plugins__editor-bar">
          <span className={`work-plugins__editor-state${editor.record.publishedRevision && editor.record.enabled ? '' : ' is-inactive'}`}>
            <i aria-hidden="true" />
            {`v${editor.record.manifest.version}`}
            {editor.record.publishedRevision ? t(editor.record.enabled ? 'plugins.manager.editor.statusEnabled' : 'plugins.manager.editor.statusDisabled') : t('plugins.manager.editor.statusDraft')}
          </span>
          <div className="work-plugins__actions">
            {!editor.record.publishedRevision ? (
              <button type="button" className="btn btn--primary" disabled={busy} onClick={() => publishPlugin(editor.record!)}>{t('plugins.common.publishAndEnable')}</button>
            ) : <>
              {editor.record.revision > editor.record.publishedRevision ? (
                <button type="button" className="btn btn--primary" disabled={busy} onClick={() => publishPlugin(editor.record!)}>{t('plugins.common.publishRevision', { revision: editor.record.revision })}</button>
              ) : null}
              <Toggle label={t('plugins.manager.editor.toggleAria', { name: editor.record.name })} checked={editor.record.enabled} disabled={busy} onChange={enabled => toggle(editor.record!, enabled)} />
            </>}
            <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => { void run(exportArchive) }}><Icon name="download" size={15} />{t('plugins.manager.editor.exportZip')}</button>
            <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => { setEditorCodeMode(true); setTab('code') }}><Icon name="file-edit-outline" size={15} />{t('plugins.manager.editor.editCode')}</button>
          </div>
        </div>
        <div className="work-plugins__editor">
          {tools.length > 0 ? <p className="work-plugins__note">{t('plugins.manager.editor.includedTools', { tools: tools.map(tool => tool.name).join(t('plugins.common.listSep')) })}</p> : null}
          {editor.record.manifest?.settingsSchema ? <PluginSettingsForm key={`settings:${editor.id}:${editor.record.revision}`} pluginId={editor.id!} pluginName={editor.record.name} /> : null}
          <PluginPermissions key={editor.id} plugins={[editor.record]} onUpdated={permissionsUpdated} onBusyChange={updateBusy} />
          <details style={{ marginTop: 18 }}>
            <summary>{t('plugins.manager.editor.versionsAndSource', { revision: editor.record.revision })}</summary>
            <ul className="work-plugins__versions">{(editor.record.revisions ?? []).map(version => <li key={version.revision}><strong>r{version.revision}</strong><span>{t(version.revision === editor.record?.publishedRevision ? 'plugins.common.published' : 'plugins.common.draft')}</span><code title={version.hash}>{version.hash.slice(0, 22)}</code></li>)}</ul>
            {editor.record.source ? <pre>{JSON.stringify(editor.record.source, null, 2)}</pre> : null}
          </details>
        </div>
      </div>
    ) : <>
      <div className="work-plugins__editor-shell"><div className="work-plugins__editor-bar"><span className="work-plugins__editor-state"><i aria-hidden="true" />{editor.record?.publishedRevision ? `${t('plugins.manager.editor.publishedStatus', { revision: editor.record.publishedRevision })}${t(editor.record.enabled ? 'plugins.manager.editor.statusEnabled' : 'plugins.manager.editor.statusDisabled')}` : t('plugins.manager.editor.unpublished')}{changed ? t('plugins.manager.editor.unsaved') : ''}</span><div className="work-plugins__actions">{editor.id ? <button type="button" className="btn btn--ghost" disabled={busy || Boolean(changed)} onClick={() => setEditorCodeMode(false)}>{t('plugins.manager.editor.backToSimple')}</button> : null}<button type="button" className="btn btn--icon btn--ghost" aria-label={t('plugins.manager.editor.exportZipAria')} title={!editor.id || changed ? t('plugins.manager.editor.exportZipSaveFirst') : t('plugins.manager.editor.exportZipTitle', { revision: editor.revision ?? 0 })} disabled={busy || !editor.id || Boolean(changed)} onClick={() => { void run(exportArchive) }}><Icon name="download" size={17} /></button><button type="button" className="btn" disabled={busy || (!changed && Boolean(editor.id))} onClick={() => { void run(save) }}>{t('plugins.manager.editor.saveDraft')}</button><button type="button" className="btn btn--primary" disabled={busy || !editor.id || Boolean(changed)} onClick={() => { void run(publish) }}>{t('plugins.common.publishAndEnable')}</button></div></div>
      <div className="work-plugins__segments" role="tablist" aria-label={t('plugins.manager.editor.tabsAria')}>{(['overview', 'code', 'test'] as const).map(value => <button key={value} type="button" role="tab" aria-selected={tab === value} disabled={busy} onClick={() => setTab(value)}>{t(value === 'overview' ? 'plugins.manager.editor.tab.overview' : value === 'code' ? 'plugins.manager.editor.tab.code' : 'plugins.manager.editor.tab.test')}</button>)}</div>
      <div className="work-plugins__editor" role="tabpanel" aria-label={t(tab === 'overview' ? 'plugins.manager.editor.tab.overview' : tab === 'code' ? 'plugins.manager.editor.tab.code' : 'plugins.manager.editor.tab.test')}>
        {tab === 'overview' ? <>{!editor.id && editor.template ? <><label className="work-plugins__field"><span>{t('plugins.manager.editor.officialTemplate')}</span><Select ariaLabel={t('plugins.manager.editor.officialTemplate')} value={editor.template.id} disabled={busy} options={templates.map(template => ({ value: template.id, label: template.name, description: template.description }))} onChange={value => { void changeTemplate(value) }} /></label><p className="work-plugins__note">{editor.template.description}</p></> : null}{!manifest ? <p role="alert">{t('plugins.manager.editor.invalidManifest')}</p> : <><div className="work-plugins__two">{([['name', t('plugins.common.name')], ['id', t('plugins.common.id')], ['version', t('plugins.common.version')]] as const).map(([key, label]) => <label className="work-plugins__field" key={key}><span>{label}</span><input className="ui-input" value={String(manifest[key] ?? '')} disabled={busy || (key === 'id' && Boolean(editor.id))} onChange={event => patchManifest(key, event.target.value)} /></label>)}</div><label className="work-plugins__field"><span>{t('plugins.common.purpose')}</span><textarea className="ui-input" rows={2} value={String(manifest.description ?? '')} disabled={busy} onChange={event => patchManifest('description', event.target.value)} /></label></>}{editor.record?.manifest?.settingsSchema ? <PluginSettingsForm key={`code-settings:${editor.id}:${editor.record.revision}`} pluginId={editor.id!} pluginName={editor.record.name} disabled={Boolean(changed)} /> : null}{editor.record ? <div style={{ marginTop: 14 }}><PluginPermissions key={editor.id} plugins={[editor.record]} disabled={Boolean(changed)} onUpdated={permissionsUpdated} onBusyChange={updateBusy} />{changed ? <p className="work-plugins__note">{t('plugins.manager.editor.saveBeforePermissions')}</p> : null}</div> : null}{editor.record ? <details style={{ marginTop: 16 }}><summary>{t('plugins.manager.editor.versionHistory', { revision: editor.record.revision })}</summary><ul className="work-plugins__versions">{(editor.record.revisions ?? []).map(version => <li key={version.revision}><strong>r{version.revision}</strong><span>{t(version.revision === editor.record?.publishedRevision ? 'plugins.common.published' : 'plugins.common.draft')}</span><code title={version.hash}>{version.hash.slice(0, 22)}</code></li>)}</ul>{editor.record.source ? <pre>{JSON.stringify(editor.record.source, null, 2)}</pre> : null}</details> : null}</> : null}
        {tab === 'code' ? <><div className="work-plugins__source-bar"><label><span className="sr-only">{t('plugins.manager.editor.fileLabel')}</span><Select ariaLabel={t('plugins.manager.editor.selectFileAria')} value={file} disabled={busy} options={[{ value: ROOT_MANIFEST, label: t('plugins.manager.editor.manifestOption', { file: ROOT_MANIFEST }) }, ...Object.keys(editor.files).filter(path => path !== ROOT_MANIFEST).map(path => ({ value: path, label: path }))]} onChange={setFile} /></label><button type="button" className="btn btn--ghost" disabled={busy} onClick={() => { let index = 1; while (editor.files[`tools/tool-${index}.ts`] !== undefined) index++; const path = `tools/tool-${index}.ts`; setEditor({ ...editor, files: { ...editor.files, [path]: '' } }); setFile(path) }}>{t('plugins.manager.editor.addFile')}</button><button type="button" className="btn btn--ghost" disabled={busy || !file || file === ROOT_MANIFEST || Object.keys(editor.files).length < 1} onClick={() => { const files = { ...editor.files }; delete files[file]; setEditor({ ...editor, files }); setFile(firstSource(files) || ROOT_MANIFEST) }}>{t('plugins.manager.editor.removeFile')}</button></div><textarea className="ui-input work-plugins__code" aria-label={t('plugins.manager.editor.codeAria', { file })} spellCheck={false} value={file === ROOT_MANIFEST ? editor.manifest : editor.files[file] ?? ''} disabled={busy || !file} onChange={event => { if (file === ROOT_MANIFEST) setEditor({ ...editor, manifest: event.target.value }); else setEditor({ ...editor, files: { ...editor.files, [file]: event.target.value } }) }} /><p className="work-plugins__note">{t(file === ROOT_MANIFEST ? 'plugins.manager.editor.codeNoteManifest' : 'plugins.manager.editor.codeNoteSource')}</p></> : null}
        {tab === 'test' ? <><p className="work-plugins__note">{t('plugins.manager.editor.testNote')}</p><label className="work-plugins__field"><span>{t('plugins.manager.editor.testTool')}</span><Select ariaLabel={t('plugins.manager.editor.testTool')} value={testTool} disabled={busy} options={tools.map(tool => ({ value: tool.name, label: tool.name }))} onChange={value => { setTestTool(value); setTestArgs(pluginExampleArgs(editor.files, value)); setTestOutput('') }} /></label><label className="work-plugins__field"><span>{t('plugins.common.argsJson')}</span><textarea className="ui-input work-plugins__args" aria-label={t('plugins.manager.editor.testArgsAria')} value={testArgs} disabled={busy} onChange={event => setTestArgs(event.target.value)} /></label><button type="button" className="btn" disabled={busy || !editor.id || Boolean(changed) || !testTool || !tools.some(tool => tool.name === testTool)} onClick={() => { void run(async () => { const result = await requestOrThrow({ method: 'POST', path: `${pluginPath(editor.id!)}/test`, body: { revision: editor.revision, tool: testTool, args: JSON.parse(testArgs) } }); if (current()) setTestOutput(JSON.stringify(result, null, 2)) }) }}>{t('plugins.manager.editor.runTest')}</button>{testOutput ? <pre className="work-plugins__result" aria-label={t('plugins.manager.editor.testResultAria')}>{testOutput}</pre> : null}</> : null}
      </div></div>
    </> : <>
      <div className="work-plugins__toolbar">
      <label className="work-plugins__search ui-input-shell"><Icon name="search" size={16} /><input className="ui-input-field" aria-label={t('plugins.manager.toolbar.searchAria')} value={query} placeholder={t('plugins.manager.toolbar.searchAria')} disabled={busy} onChange={event => { setQuery(event.target.value); setSelection([]) }} /></label>
      <div className="work-plugins__actions">
        {selectionMode ? <>
          <label className="work-plugins__selection"><SelectionCheckbox label={t('plugins.manager.toolbar.selectAllAria')} checked={Boolean(filtered.length) && selectedVisible === filtered.length} mixed={selectedVisible > 0 && selectedVisible < filtered.length} disabled={busy || loading || !filtered.length} onChange={toggleAll} /><span>{t('plugins.manager.toolbar.selectedCount', { count: selectedPlugins.length })}</span></label>
          {selectionMode === 'delete' ? <button type="button" className="btn btn--icon btn--ghost work-plugins__delete" aria-label={t('plugins.manager.toolbar.deleteSelectedAria')} title={t('plugins.manager.toolbar.deleteSelectedAria')} disabled={busy || loading || !selectedPlugins.length} onClick={() => { void removeSelected() }}><Icon name="trash" size={16} /></button> : null}
          <button type="button" className="btn btn--ghost" disabled={busy} onClick={endSelection}>{t('plugins.common.done')}</button>
        </> : <>
          {plugins.length > 1 ? <>
            <button type="button" className="btn btn--ghost" disabled={busy || loading} onClick={() => { setSelectionMode('permissions'); setSelection([]) }}><Icon name="shield" size={16} />{t('plugins.manager.toolbar.managePermissions')}</button>
            <button type="button" className="btn btn--ghost" disabled={busy || loading} onClick={() => { setSelectionMode('delete'); setSelection([]) }}><Icon name="checkbox-multiple-marked-outline" size={16} />{t('plugins.manager.toolbar.batchDelete')}</button>
          </> : null}
        </>}
        <button type="button" className="btn btn--icon btn--ghost work-plugins__refresh" aria-label={t('plugins.manager.toolbar.refreshAria')} title={t('plugins.manager.toolbar.refreshAria')} disabled={loading || busy} onClick={refreshAll}><Icon name="refresh" size={16} /></button>
      </div>
    </div>
      {loading ? <p className="work-plugins__empty" role="status">{t('plugins.manager.list.loading')}</p> : filtered.length ? <ul className="work-plugins__list" aria-label={t('plugins.manager.list.aria')}>{filtered.map(plugin => <li key={plugin.id} className={selectionMode && selection.includes(plugin.id) ? 'is-selected' : undefined}>
        {selectionMode ? <SelectionCheckbox label={t('plugins.manager.list.selectAria', { name: plugin.name })} checked={selection.includes(plugin.id)} disabled={busy} onChange={() => toggleSelection(plugin.id)} /> : null}
        <button type="button" className="work-plugins__row" aria-label={t(selectionMode ? 'plugins.manager.list.checkAria' : 'plugins.manager.list.openAria', { name: plugin.name })} aria-pressed={selectionMode ? selection.includes(plugin.id) : undefined} disabled={busy} onClick={() => selectionMode ? toggleSelection(plugin.id) : launch(plugin)}><Icon name="puzzle" size={20} /><span className="work-plugins__copy"><strong>{plugin.name}</strong><span>{plugin.description}</span></span><small>{plugin.publishedRevision ? t(plugin.enabled ? 'plugins.common.enabled' : 'plugins.common.disabled') : t('plugins.common.draft')}</small></button>
        {!selectionMode ? <>{plugin.publishedRevision ? <>{plugin.revision > plugin.publishedRevision ? <button type="button" className="btn btn--sm work-plugins__publish" disabled={busy} onClick={() => publishPlugin(plugin)}>{t('plugins.common.publishRevision', { revision: plugin.revision })}</button> : null}<Toggle label={t('plugins.manager.editor.toggleAria', { name: plugin.name })} checked={plugin.enabled} disabled={busy} onChange={enabled => toggle(plugin, enabled)} /></> : <button type="button" className="btn btn--sm btn--primary" disabled={busy} onClick={() => publishPlugin(plugin)}>{t('plugins.common.publishAndEnable')}</button>}<button type="button" className="btn btn--ghost" aria-label={t('plugins.manager.list.settingsAria', { name: plugin.name })} title={t(studioMode ? 'plugins.common.editPlugin' : 'plugins.manager.list.settingsTitle')} disabled={busy} onClick={() => { void open(plugin) }}><Icon name={studioMode ? 'file-edit-outline' : 'settings'} size={16} /></button><button type="button" className="btn btn--ghost work-plugins__delete" aria-label={t('plugins.manager.list.deleteAria', { name: plugin.name })} title={t('plugins.common.deletePlugin')} disabled={busy} onClick={() => { void remove(plugin) }}><Icon name="trash" size={16} /></button></> : null}
      </li>)}</ul>
        : <div className="work-plugins__empty"><Icon name="puzzle" size={32} /><h2>{t(query ? 'plugins.manager.empty.noMatchTitle' : 'plugins.manager.empty.firstTitle')}</h2><p>{t(query ? 'plugins.manager.empty.noMatchDesc' : 'plugins.manager.empty.firstDesc')}</p></div>}
      {selectionMode === 'permissions' && selectedPlugins.length > 0 ? <div className="work-plugins__surface" style={{ marginTop: 14 }}><PluginPermissions key={selectedPlugins.map(p => p.id).join(',')} plugins={selectedPlugins} onUpdated={permissionsUpdated} onBusyChange={updateBusy} /></div> : null}
    </>}
  </section>
}
