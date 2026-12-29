import { useCallback, useEffect, useId, useRef, useState, type JSX } from 'react'
import { getEngineSource } from '@renderer/core/engine/source'
import { sessionWorkspaceContext } from '@renderer/core/workspace/fs-client'
import { Icon } from '@renderer/ui/icons'
import { Popover } from '@renderer/ui/Popover'
import { Spinner } from '@renderer/ui/ui-primitives'
import { sessionWorkspacePathKey } from '../workspace/workspace-history'
import { useT } from '@renderer/core/i18n'
import './composer-workspace.css'

interface WorkspaceSelection {
  history: readonly { path: string }[]
  busy: boolean
  reason: string | null
  onSelect: (path: string | null) => Promise<boolean>
  onBrowse: () => Promise<boolean>
}

/** A task's saved folder is a selection hint. Existing conversations display
 * the engine's binding, including scratch and remote directories. */
export function ComposerWorkspace({ sessionId, selectedPath, runId, draft, ready, active, remote, selection, onNewWorkspace }: {
  sessionId: string | null
  selectedPath: string | null
  runId?: string
  draft: boolean
  ready: boolean
  active: boolean
  remote: boolean
  selection?: WorkspaceSelection
  onNewWorkspace?: () => void
}): JSX.Element {
  const t = useT()
  const source = getEngineSource()
  const sessionKey = JSON.stringify([source, sessionId])
  const scope = JSON.stringify([source, sessionId, selectedPath, runId, draft])
  const [resolved, setResolved] = useState<{ sessionKey: string; scope: string; root?: string; error?: string }>()
  const lastDraftRef = useRef<{ sessionKey: string; root: string | null } | null>(null)
  if (draft && sessionId) {
    lastDraftRef.current = { sessionKey, root: selectedPath }
  } else if (!sessionId || lastDraftRef.current?.sessionKey !== sessionKey) {
    lastDraftRef.current = null
  }
  const [open, setOpen] = useState(false)
  const [retry, setRetry] = useState(0)
  const [retrying, setRetrying] = useState(false)
  const [query, setQuery] = useState('')
  const [editingPath, setEditingPath] = useState(false)
  const [path, setPath] = useState('')
  const [picking, setPicking] = useState(false)
  const [failed, setFailed] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const reasonId = useId()
  const openRef = useRef(open)
  openRef.current = open
  const current = resolved?.sessionKey === sessionKey ? resolved : undefined
  // Keep a live draft->running transition on the same session showing the root
  // the user just sent with, while existing sessions never fall back to a stale
  // local hint before the engine confirms the binding.
  const draftFallback = !draft && lastDraftRef.current?.sessionKey === sessionKey ? lastDraftRef.current : undefined
  const unavailable = Boolean(!draft && current?.error)
  const focusChoices = useCallback((element: HTMLDivElement | null): void => {
    if (!element) return
    // The picker is portalled: move keyboard focus with it instead of tabbing through the page behind it.
    requestAnimationFrame(() => {
      if (!element.isConnected || !openRef.current) return
      const focus = element.querySelector<HTMLElement>('input[type="search"]')
        ?? element.querySelector<HTMLElement>('button[aria-pressed="true"]:not(:disabled)')
        ?? element.querySelector<HTMLElement>('button:not(:disabled)')
      focus?.focus({ preventScroll: true })
    })
  }, [])
  useEffect(() => { setOpen(false); setFailed(false); setRetrying(false) }, [source, sessionId, draft])
  useEffect(() => {
    if (!active || !ready || draft || !sessionId) return
    let current = true
    void sessionWorkspaceContext(sessionId).then(context => {
      if (current && source === getEngineSource()) setResolved({ sessionKey, scope, root: context.root })
    }).catch((cause: unknown) => {
      if (current && source === getEngineSource()) setResolved({ sessionKey, scope, error: cause instanceof Error ? cause.message : t('composer.workspace.confirmFailed') })
    }).finally(() => {
      if (current && source === getEngineSource()) setRetrying(false)
    })
    return () => { current = false }
  }, [active, ready, draft, sessionId, sessionKey, scope, source, retry, t])
  const root = draft ? selectedPath : current?.root ?? (!unavailable ? draftFallback?.root ?? undefined : undefined)
  const name = root?.split(/[\\/]/).filter(Boolean).at(-1) || root
  const label = name ? t('composer.workspace.named', { name }) : draft || (draftFallback && !unavailable) ? t('composer.workspace.default') : !ready ? t('composer.workspace.disconnected') : unavailable ? t('composer.workspace.originalUnavailable') : t('composer.workspace.confirming')
  const detail = root ?? (draft || (draftFallback && !unavailable) ? t('composer.workspace.defaultDetail') : current?.error ?? (!ready ? t('composer.workspace.disconnectedDetail') : t('composer.workspace.loadingDetail')))
  const busy = picking || selection?.busy
  const disabled = Boolean(busy || selection?.reason)
  const history = selection?.history.filter(item => item.path.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) ?? []
  const select = async (next: string | null): Promise<void> => {
    if (!selection || disabled) return
    setFailed(false)
    setPicking(true)
    try {
      if (await selection.onSelect(next)) { setOpen(false); triggerRef.current?.focus() }
      else setFailed(true)
    } catch { setFailed(true) }
    finally { setPicking(false) }
  }
  return <div className="work-composer-workspace">
  <Popover key={JSON.stringify([source, sessionId])} className="work-composer-workspace__popover"
    panelClassName={selection ? 'work-workspace-picker' : 'work-composer-workspace__details'}
    placement="up" align="start" width={360} label={selection ? t('composer.workspace.select') : t('composer.workspace.current')} disabled={!active}
    open={open} onOpenChange={next => { setOpen(next); if (next) { setQuery(''); setEditingPath(false); setFailed(false) } }}
    trigger={({ open }) => <button type="button" ref={triggerRef} className="work-composer-workspace__trigger"
      title={detail} aria-label={t('composer.workspace.currentAria', { path: root ?? label })} aria-haspopup="dialog" aria-expanded={open} aria-busy={busy}
      aria-describedby={open && selection?.reason ? reasonId : undefined}>
      {busy ? <Spinner size={13} /> : <Icon name="folder-outline" size={13} aria-hidden="true" />}
      <span>{label}</span>
      {selection && <Icon name="chevron-down" size={12} aria-hidden="true" />}
    </button>}>
    {selection ? <div ref={focusChoices} className="work-workspace-picker__content">
      <div className="work-workspace-picker__current">
        <div><strong>{t('composer.workspace.current')}</strong>{selection.reason && <span title={selection.reason}>{t('composer.workspace.fixed')}</span>}</div>
        <p title={detail}>{detail}</p>
      </div>
      {selection.history.length > 5 && <label className="work-workspace-picker__search">
        <Icon name="search" size={13} aria-hidden="true" />
        <input type="search" aria-label={t('composer.workspace.search')} placeholder={t('composer.workspace.search')} value={query} onChange={event => setQuery(event.target.value)} />
      </label>}
      <button type="button" className="work-workspace-picker__item work-workspace-picker__item--default" aria-label={t('composer.workspace.useDefaultAria')} aria-pressed={!selectedPath}
        title={t('composer.workspace.useDefaultTitle')}
        disabled={disabled} onClick={() => void select(null)}>
        <Icon name="folder-outline" size={15} aria-hidden="true" />
        <span><strong>{t('composer.workspace.default')}</strong><small>{t('composer.workspace.useDefaultSub')}</small></span>
        <span className="work-workspace-picker__check-slot" aria-hidden="true">{!selectedPath ? <Icon name="check" size={14} /> : null}</span>
      </button>
      {!!selection.history.length && <>
        <div className="work-workspace-picker__section">{t('composer.workspace.recent')}</div>
        <div className="work-workspace-picker__history" aria-label={t('composer.workspace.recentAria')}>
          {history.map(item => <button type="button" key={item.path} className="work-workspace-picker__item"
            aria-label={t('composer.workspace.usePathAria', { path: item.path })} aria-pressed={Boolean(selectedPath && sessionWorkspacePathKey(selectedPath) === sessionWorkspacePathKey(item.path))} title={item.path}
            disabled={disabled} onClick={() => void select(item.path)}>
            <Icon name="folder-outline" size={15} aria-hidden="true" />
            <span><strong>{item.path.split(/[\\/]/).filter(Boolean).at(-1) || item.path}</strong><small dir="rtl"><bdi dir="ltr">{item.path}</bdi></small></span>
            <span className="work-workspace-picker__check-slot" aria-hidden="true">{selectedPath && sessionWorkspacePathKey(selectedPath) === sessionWorkspacePathKey(item.path) ? <Icon name="check" size={14} /> : null}</span>
          </button>)}
          {!history.length && <p className="work-workspace-picker__empty">{t('composer.workspace.emptyMatch')}</p>}
        </div>
      </>}
      {selection.reason && <p id={reasonId} className="work-workspace-picker__locked" title={selection.reason}>
        <Icon name="info" size={13} aria-hidden="true" />
        <span>{selection.reason}</span>
      </p>}
      <div className="work-workspace-picker__actions">
        {remote ? <button type="button" disabled={disabled} onClick={() => { setEditingPath(!editingPath); setPath(selectedPath ?? '') }}>
          <Icon name="plus" size={14} aria-hidden="true" />{t('composer.workspace.enterPath')}
        </button> : <button type="button" disabled={disabled} onClick={() => {
          setOpen(false); setPicking(true)
          void selection.onBrowse().catch(() => setFailed(true)).finally(() => setPicking(false))
        }}><Icon name="folder-outline" size={14} aria-hidden="true" />{t('composer.workspace.browseFolder')}</button>}
      </div>
      {editingPath && <form className="work-workspace-picker__path" onSubmit={event => { event.preventDefault(); void select(path.trim()) }}>
        <input autoFocus aria-label={t('composer.workspace.remotePathLabel')} placeholder={t('composer.workspace.remotePathPlaceholder')} value={path} disabled={disabled} onChange={event => setPath(event.target.value)} />
        <button type="submit" disabled={disabled || !path.trim()}>{t('composer.workspace.useThis')}</button>
      </form>}
      {failed && <p className="work-workspace-picker__notice" role="alert">{t('composer.workspace.switchFailed')}</p>}
    </div> : <><strong>{draft ? t('composer.workspace.selected') : unavailable ? t('composer.workspace.originalUnavailable') : remote ? t('composer.workspace.currentRemote') : t('composer.workspace.current')}</strong><p>{detail}</p>
      {unavailable && <div ref={focusChoices} className="work-composer-workspace__recovery">
        {selectedPath && <small title={selectedPath}>{t('composer.workspace.lastDirectory')}<bdi dir="ltr">{selectedPath}</bdi></small>}
        <p>{t('composer.workspace.bindingUnchanged')}</p>
        <div className="work-composer-workspace__recovery-actions">
          <button type="button" disabled={retrying} onClick={() => {
            setRetrying(true)
            setRetry(value => value + 1)
          }}>
            {retrying ? <Spinner size={13} /> : <Icon name="refresh" size={13} aria-hidden="true" />}
            {retrying ? t('composer.workspace.retrying') : t('composer.workspace.retryOriginal')}
          </button>
          {onNewWorkspace && <button type="button" onClick={() => {
            setOpen(false)
            triggerRef.current?.focus({ preventScroll: true })
            onNewWorkspace()
          }}>
            <Icon name="folder-outline" size={13} aria-hidden="true" />{t('composer.workspace.openNew')}
          </button>}
        </div>
      </div>}
    </>}
  </Popover>
  {selection && selectedPath && <button type="button" className="work-composer-workspace__clear"
    aria-label={t('composer.workspace.clearAria')} title={selection.reason ?? t('composer.workspace.clearTitle')}
    disabled={disabled} onClick={() => void select(null)}><Icon name="close" size={12} aria-hidden="true" /></button>}
  </div>
}
