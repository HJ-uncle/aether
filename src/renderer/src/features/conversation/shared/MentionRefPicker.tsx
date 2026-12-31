import { useCallback, useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { useAgentCatalogue } from '@renderer/core/engine/use-agent-catalogue'
import { BUILTIN_AGENTS, builtinAgentReference } from '@shared/builtin-agents'
import { agentMentionSearch, type AgentReferenceIdentity } from './agent-references'
import { isRemoteEngine } from '@renderer/core/engine/source'
import { useFileReferences, type FileReferenceEntry } from './FileRefPalette'
import { AttachmentOption } from './AttachmentRefPicker'
import { MaterialOption, MaterialOptionGroup, useMaterialOptions, type MaterialPickerOption, type MaterialPickerProps } from '../../materials/MaterialOptions'
import { attachmentMention, type AttachmentReference } from './attachment-references'
import { formatPathDisplay, type Mention } from './mention-context'
import { agentReferenceIcon } from './agent-mention-icon'
import { useToolkitCatalogue } from '@renderer/core/engine/toolkit-catalogue'
import { FileGlyph } from '@renderer/features/explorer/FileGlyph'
import { Icon } from '@renderer/ui/icons'
import { isPluginToolkitId } from '@shared/toolkits'
import { ToolkitIcon } from './toolkit-icons'
import { filterExplicitMentionToolkits, parseExplicitMentionToolkitQuery } from './picker-boundary'
import { isMotionInteractive } from '@renderer/ui/motion'
import { isTopOverlay } from '@renderer/ui/overlay'
import { usePickerPointerSelection } from '@renderer/ui/usePickerPointerSelection'
import './mention-ref-picker.css'

const NO_ATTACHMENTS: readonly AttachmentReference[] = []
const NO_TOOLKITS: readonly string[] = []
type ReferenceOption = { id: string } & (
  | { kind: 'attachment'; reference: AttachmentReference }
  | { kind: 'history-image'; reference: AttachmentReference }
  | MaterialPickerOption
  | { kind: 'file'; entry: FileReferenceEntry }
  | { kind: 'agent'; agent: AgentReferenceIdentity }
  | { kind: 'toolkit'; toolkitId: string; name: string; description: string; available: boolean; reason?: string }
)

/** One list owns keyboard selection; data providers never compete for events. */
export function MentionRefPicker({ root, query, open = true, showSearch = false, attachments = NO_ATTACHMENTS,
  historyImages = NO_ATTACHMENTS, sessionId, attachmentSessionId = sessionId, selectedToolkits = NO_TOOLKITS, materials,
  toolkitSessionId, toolkitAgentId, toolkitSelectionReady = true, onSelectToolkit, onSelect, onClose }: {
  materials?: MaterialPickerProps
  root: string | null
  query: string
  open?: boolean
  showSearch?: boolean
  attachments?: readonly AttachmentReference[]
  historyImages?: readonly AttachmentReference[]
  sessionId?: string
  attachmentSessionId?: string
  selectedToolkits?: readonly string[]
  toolkitSessionId?: string
  toolkitAgentId?: string
  toolkitSelectionReady?: boolean
  onSelectToolkit?: (id: string, name: string) => void
  onSelect: (mention: Mention) => void
  onClose: () => void
}): JSX.Element {
  const t = useT()
  const [search, setSearch] = useState('')
  const [activeId, setActiveId] = useState<string | null>(null)
  const id = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const pointerSelection = usePickerPointerSelection(open)
  const wasOpen = useRef(false)
  const keyword = showSearch ? search : query
  const agentAlias = agentMentionSearch(keyword)
  const explicitToolkitQuery = onSelectToolkit ? parseExplicitMentionToolkitQuery(keyword) : null
  const materialOptions = useMaterialOptions(materials, keyword)
  const agents = useAgentCatalogue(open && explicitToolkitQuery === null)
  const files = useFileReferences(root, keyword, sessionId, open && agentAlias === null && explicitToolkitQuery === null && (Boolean(sessionId) || !isRemoteEngine()))
  const toolkits = useToolkitCatalogue(open && Boolean(onSelectToolkit) && explicitToolkitQuery !== null, toolkitSessionId, toolkitAgentId, root)
  const attachmentOptions = useMemo<ReferenceOption[]>(() => agentAlias !== null || explicitToolkitQuery !== null ? [] : attachments
    .filter(reference => `${reference.label} ${reference.file.name}`.toLowerCase().includes(keyword.trim().toLowerCase()))
    .map(reference => ({ id: `attachment:${reference.id}`, kind: 'attachment', reference })), [attachments, keyword, agentAlias, explicitToolkitQuery])
  const historyOptions = useMemo<ReferenceOption[]>(() => {
    const needle = keyword.trim().toLowerCase()
    if (!needle || agentAlias !== null || explicitToolkitQuery !== null) return []
    return historyImages
      .filter(reference => `${reference.label} ${reference.file.name}`.toLowerCase().includes(needle))
      .map(reference => ({ id: `history-image:${reference.id}`, kind: 'history-image', reference }))
  }, [historyImages, keyword, agentAlias, explicitToolkitQuery])
  const fileOptions = useMemo<ReferenceOption[]>(() => agentAlias !== null || explicitToolkitQuery !== null ? [] : (keyword.trim() ? files.filtered : files.filtered.slice(0, 3))
    .map(entry => ({ id: `${entry.isDir ? 'dir' : 'file'}:${entry.path}`, kind: 'file', entry })), [files.filtered, agentAlias, explicitToolkitQuery, keyword])
  const agentOptions = useMemo<ReferenceOption[]>(() => {
    if (!open || explicitToolkitQuery !== null) return []
    const needle = (agentAlias ?? keyword).trim().toLowerCase()
    const builtinAgents: AgentReferenceIdentity[] = BUILTIN_AGENTS.map(item => ({
      id: `builtin:${item.role}`,
      name: t(`collaboration.builtinRole.${item.role}.name`),
      description: t(`collaboration.builtinRole.${item.role}.description`),
      builtinRole: item.role
    }))
    const choices: AgentReferenceIdentity[] = [...builtinAgents, ...(agents.value ?? [])]
    return choices.filter(agent => !needle || `${agent.name} ${agent.id} ${agent.description ?? ''}`.toLowerCase().includes(needle))
      .slice(0, 20).map(agent => ({ id: `agent:${agent.id}`, kind: 'agent', agent }))
  }, [open, agentAlias, keyword, agents.value, explicitToolkitQuery, t])
  // Toolkits live in `/` by default; only an explicit `@toolkit` prefix surfaces them here for compatibility.
  const toolkitOptions = useMemo<ReferenceOption[]>(() => !onSelectToolkit ? [] : filterExplicitMentionToolkits(toolkits.items, keyword, toolkitSelectionReady),
    [keyword, onSelectToolkit, toolkits.items, toolkitSelectionReady])
  const toolkitGroups = useMemo(() => [
    { key: 'builtin', nameKey: 'conversation.s2.mentionPicker.builtinToolkits', headingKey: 'conversation.s2.mentionPicker.builtinToolkitsHeading', items: toolkitOptions.filter(option => option.kind === 'toolkit' && !isPluginToolkitId(option.toolkitId)) },
    { key: 'plugin', nameKey: 'conversation.s2.mentionPicker.pluginToolkits', headingKey: 'conversation.s2.mentionPicker.pluginToolkitsHeading', items: toolkitOptions.filter(option => option.kind === 'toolkit' && isPluginToolkitId(option.toolkitId)) },
  ].filter(group => group.items.length), [toolkitOptions])
  // Keyboard traversal must follow the visible groups even if the engine interleaves sources.
  const options = useMemo(() => [...materialOptions, ...attachmentOptions, ...historyOptions, ...fileOptions, ...agentOptions, ...toolkitGroups.flatMap(group => group.items)],
    [materialOptions, attachmentOptions, historyOptions, fileOptions, agentOptions, toolkitGroups])
  const active = options.find(option => option.id === activeId) ?? options[0]
  const activeIndex = active ? options.indexOf(active) : -1
  const optionId = (option: ReferenceOption): string => `${id}-option-${encodeURIComponent(option.id)}`

  useEffect(() => {
    const opening = open && !wasOpen.current
    wasOpen.current = open
    if (opening) { setSearch(''); setActiveId(null) }
  }, [open])
  useEffect(() => setActiveId(null), [keyword])
  useEffect(() => {
    // Async discovery may add rows ahead of the active item. Preserve its identity.
    setActiveId(previous => options.some(option => option.id === previous) ? previous : options[0]?.id ?? null)
  }, [options])
  useEffect(() => {
    if (!open || !isMotionInteractive(rootRef.current)) return
    rootRef.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [active?.id, open])

  const select = useCallback((option: ReferenceOption): void => {
    if (option.kind === 'toolkit' && !option.available) return
    if (option.kind === 'material') { materials?.onSelect(option.choice); return }
    if (option.kind === 'attachment' || option.kind === 'history-image') onSelect(attachmentMention(option.reference))
    else if (option.kind === 'file') onSelect({ source: option.entry.isDir ? 'dir' : 'file', path: option.entry.path, displayText: formatPathDisplay(option.entry.path) })
    else if (option.kind === 'agent') {
      const { builtinRole, id, name } = option.agent
      const path = builtinRole ? builtinAgentReference(builtinRole, crypto.randomUUID()) : id
      onSelect({ source: 'agent', path, displayText: name })
    } else onSelectToolkit?.(option.toolkitId, option.name)
    onClose()
  }, [onSelect, onSelectToolkit, materials, onClose])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!open || !isMotionInteractive(rootRef.current)) return
      const owner = rootRef.current?.closest<HTMLElement>('[data-overlay-id]')?.dataset.overlayId
      if (owner && (!isTopOverlay(owner) || event.key === 'Escape')) return
      if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.target instanceof Element && event.target.closest('[data-mention-list-control]')) return
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', 'Tab'].includes(event.key)) return
      pointerSelection.markKeyboard()
      event.preventDefault()
      event.stopPropagation()
      if (!options.length) return
      if (event.key === 'Enter' || event.key === 'Tab') { if (active) select(active); return }
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
        : (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length
      setActiveId(options[next].id)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, options, active, activeIndex, select, onClose, pointerSelection.markKeyboard])

  const renderOption = (option: ReferenceOption): JSX.Element => {
    const selected = active?.id === option.id
    if (option.kind === 'material') return <MaterialOption key={option.id} id={optionId(option)} choice={option.choice} active={selected}
      onActivate={event => { if (pointerSelection.canActivate(event)) setActiveId(option.id) }} onSelect={() => select(option)} />
    if (option.kind === 'attachment' || option.kind === 'history-image') return <AttachmentOption key={option.id} optionId={optionId(option)} tabIndex={-1}
      root={root} sessionId={attachmentSessionId} reference={option.reference} active={selected}
      onActivate={event => { if (pointerSelection.canActivate(event)) setActiveId(option.id) }} onSelect={() => select(option)} />
    const isFile = option.kind === 'file'
    const name = isFile ? option.entry.path.split('/').pop() ?? option.entry.path : option.kind === 'agent' ? option.agent.name : option.name
    const description = isFile ? option.entry.path : option.kind === 'agent' ? option.agent.description || option.agent.id : option.reason || option.description
    const enabled = option.kind === 'toolkit' && selectedToolkits.includes(option.toolkitId)
    return <button key={option.id} id={optionId(option)} type="button" role="option" aria-selected={selected} tabIndex={-1}
      aria-disabled={option.kind === 'toolkit' && !option.available || undefined}
      className={`mention-ref-picker__item${selected ? ' is-active' : ''}${isFile ? ' mention-ref-picker__item--file' : ''}`}
      data-reference-kind={option.kind} data-toolkit-id={option.kind === 'toolkit' ? option.toolkitId : undefined}
      data-toolkit-selected={option.kind === 'toolkit' ? enabled : undefined}
      title={`${name}\n${description}`}
      aria-label={enabled ? t('conversation.s2.mentionPicker.toolkitAddedAria', { name, description }) : undefined}
      onMouseDown={event => event.preventDefault()} onClick={() => select(option)}
      onPointerEnter={event => { if (pointerSelection.canActivate(event)) setActiveId(option.id) }}
      onPointerMove={event => { if (pointerSelection.canActivate(event)) setActiveId(option.id) }}>
      <span className="mention-ref-picker__icon" aria-hidden="true">{isFile
        ? option.entry.isDir ? <span className="file-palette__dir" /> : <FileGlyph name={name} size={16} />
        : option.kind === 'agent' ? <Icon name={agentReferenceIcon(option.agent.id, option.agent.builtinRole)} size={16} />
        : <ToolkitIcon id={option.toolkitId} />}</span>
      <span className="mention-ref-picker__copy"><strong>{name}</strong><small className={isFile ? 'file-palette__path' : undefined}>{description}</small></span>
      {option.kind === 'toolkit' ? <span className="mention-ref-picker__check" aria-hidden="true">{enabled ? <Icon name="check" size={14} /> : null}</span> : null}
    </button>
  }
  const hasFileScope = agentAlias === null && explicitToolkitQuery === null && Boolean(root || sessionId)
  const showFiles = hasFileScope && (fileOptions.length > 0 || files.loading || files.error)
  const showAgents = explicitToolkitQuery === null && (agentOptions.length > 0 || agents.loading || agents.error)
  const showToolkitStatus = explicitToolkitQuery !== null
  const loading = (explicitToolkitQuery === null && agents.loading) || (showToolkitStatus && toolkits.loading) || (hasFileScope && files.loading)
  return <div ref={rootRef} className="mention-ref-picker">
    {showSearch ? <input className="mention-ref-picker__search ui-input ui-input--compact" aria-label={t('conversation.s2.mentionPicker.searchAria')} autoFocus value={search}
      aria-controls={`${id}-list`} aria-activedescendant={active ? optionId(active) : undefined}
      placeholder={t('conversation.s2.mentionPicker.searchPlaceholder')} onChange={event => setSearch(event.target.value)} /> : null}
    <div id={`${id}-list`} className="mention-ref-picker__list" role="listbox" aria-label={t('conversation.s2.mentionPicker.listboxAria')} aria-busy={loading}
      aria-activedescendant={active ? optionId(active) : undefined}>
      {explicitToolkitQuery === null && materials && <MaterialOptionGroup notice={materials.notice}>{materialOptions.map(renderOption)}</MaterialOptionGroup>}
      {attachmentOptions.length ? <div role="group" aria-label={t('conversation.s2.mentionPicker.currentAttachments')} className="mention-ref-picker__group">
        <div className="mention-ref-picker__heading" aria-hidden="true">{t('conversation.s2.mentionPicker.currentAttachments')}</div>{attachmentOptions.map(renderOption)}
      </div> : null}
      {historyOptions.length ? <div role="group" aria-label={t('conversation.s2.mentionPicker.historyImages')} className="mention-ref-picker__group">
        <div className="mention-ref-picker__heading" aria-hidden="true">{t('conversation.s2.mentionPicker.historyImages')}</div>{historyOptions.map(renderOption)}
      </div> : null}
      {showFiles ? <div role="group" aria-label={t('conversation.s2.mentionPicker.filesAndDirs')} className="mention-ref-picker__group">
        <div className="mention-ref-picker__heading" aria-hidden="true">{t('conversation.s2.mentionPicker.filesAndDirs')}</div>{fileOptions.map(renderOption)}
        {!keyword.trim() && files.filtered.length > 3 ? <div className="mention-ref-picker__more">{t('conversation.s2.mentionPicker.typeToFindMoreFiles')}</div> : null}
        {files.loading ? <div className="mention-ref-picker__empty" role="status">{t('conversation.s2.mentionPicker.loadingFiles')}</div> : files.error ?
          <div className="mention-ref-picker__empty" role="alert">{files.error}<button type="button" data-mention-list-control className="mention-ref-picker__retry" onClick={files.retry}>{t('conversation.s2.mentionPicker.retry')}</button></div> : null}
      </div> : null}
      {showAgents ? <div role="group" aria-label={t('conversation.s2.mentionPicker.collabAgents')} aria-busy={agents.loading} className="mention-ref-picker__group">
        <div className="mention-ref-picker__heading" aria-hidden="true">{t('conversation.s2.mentionPicker.collabAgents')}</div>{agentOptions.map(renderOption)}
        {agents.loading ? <div className="mention-ref-picker__empty" role="status">{t('conversation.s2.mentionPicker.loadingAgents')}</div> : agents.error ?
          <div className="mention-ref-picker__empty" role="alert">{agents.error}<button type="button" data-mention-list-control className="mention-ref-picker__retry" onClick={agents.retry}>{t('conversation.s2.mentionPicker.retry')}</button></div> : null}
      </div> : null}
      {toolkitGroups.map(group => <div key={group.key} role="group" aria-label={t(group.nameKey)} className="mention-ref-picker__group">
        <div className="mention-ref-picker__heading" aria-hidden="true">{t(group.headingKey)}</div>{group.items.map(renderOption)}
      </div>)}
      {showToolkitStatus && toolkits.loading ? <div className="mention-ref-picker__empty" role="status">{t('conversation.s2.mentionPicker.loadingToolkits')}</div> : showToolkitStatus && toolkits.error ?
        <div className="mention-ref-picker__empty" role="alert">{toolkits.error}<button type="button" data-mention-list-control className="mention-ref-picker__retry" onClick={toolkits.retry}>{t('conversation.s2.mentionPicker.retry')}</button></div> : null}
      {!options.length && !loading && !files.error && !agents.error && !(showToolkitStatus && toolkits.error) ? <div className="mention-ref-picker__empty">{explicitToolkitQuery !== null ? t('conversation.s2.mentionPicker.noMatchingToolkits') : t('conversation.s2.mentionPicker.noMatchingRefs')}</div> : null}
    </div>
  </div>
}
