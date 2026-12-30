import { ErrorText } from '@renderer/ui/ErrorText'
import { t, useT } from '@renderer/core/i18n'
import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import { requestOrThrow } from '@renderer/core/engine/client'
import { getEngineSource } from '@renderer/core/engine/source'
import { isTaskPlanControl } from '@renderer/core/engine/task-plan'
import { toolDisplayName } from '@renderer/core/engine/tool-labels'
import { isChatModel } from '@shared/model-kind'
import { isSelectableModel } from '@renderer/core/engine/model-selection'
import { useModels } from '@renderer/core/engine/model-store'
import { listKnowledgeBases, type KnowledgeBase } from '@renderer/core/engine/knowledge'
import { sessionWorkspaceQuery } from '@renderer/core/workspace/fs-client'
import { subscribeResourceCatalogueChanges } from '@renderer/core/engine/resource-catalogue'
import { toast } from '@renderer/core/toast'
import { Dialog } from '@renderer/ui/Dialog'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { Select } from '@renderer/ui/Select'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import type { AgentReferenceIdentity as AgentDefinition } from '../conversation/shared/agent-references'
import { loadAgentTaskMode, saveAgentTaskMode } from '../conversation/shared/task-mode-store'
import { notifySessionAgentsChanged } from './agent-identity'
import {
  canonicalAgentToolName,
  isCustomAgent,
  subscribeAgentCatalogueChanges,
  visibleAgentToolCatalogue
} from '@renderer/core/engine/agent-catalogue'
import { groupAgentTools, selectAgentToolGroup } from './agent-tool-groups'
import {
  AGENT_TOOL_PRESETS,
  matchesToolSelection,
  resolveAgentToolPreset
} from './agent-tool-presets'
import {
  SESSION_AGENT_TEMPLATES,
  hasAgentTemplateEdits,
  type AgentTemplateContent
} from './agent-templates'
import './agent-manager.css'

interface AgentDraft {
  id?: string
  name: string
  description: string
  systemPrompt: string
  model: string
  temperature: string
  taskMode: boolean
  skills: string[]
  mcpServers: string[]
  knowledgeBases: string[]
  allowedTools: string[]
  toolsInitialized: boolean
}
interface ResourceChoice {
  id: string
  label: string
  description?: string
  defaultEnabled?: boolean
  summary?: string
  category?: string
  source?: string
  unavailable?: boolean
}
type ResourceKey = 'skills' | 'mcpServers' | 'knowledgeBases' | 'allowedTools'
type BindingResourceKey = 'skills' | 'mcpServers' | 'knowledgeBases'
type EditorTab = 'basics' | 'resources' | 'tools'
interface ResourceState {
  options: ResourceChoice[]
  loading: boolean
  error: string
}
const resourceLabel = (key: ResourceKey): string => t(`agents.resource.${key}`)
const bindingResourceKeys: BindingResourceKey[] = ['skills', 'mcpServers', 'knowledgeBases']
const resourceKeys: ResourceKey[] = [...bindingResourceKeys, 'allowedTools']
const emptyResource = (): ResourceState => ({ options: [], loading: false, error: '' })
const resourceState = (): Record<ResourceKey, ResourceState> => ({
  skills: emptyResource(),
  mcpServers: emptyResource(),
  knowledgeBases: emptyResource(),
  allowedTools: emptyResource()
})
const newDraft = (): AgentDraft => ({
  name: '',
  description: '',
  systemPrompt: '',
  model: '',
  temperature: '',
  taskMode: false,
  skills: [],
  mcpServers: [],
  knowledgeBases: [],
  allowedTools: [],
  toolsInitialized: false
})
function listResult<T>(value: T[] | { list?: T[] }): T[] {
  return Array.isArray(value) ? value : (value.list ?? [])
}
function toggle(values: string[], value: string): string[] {
  return values.includes(value) ? values.filter((item) => item !== value) : [...values, value]
}
function defaultAgentTools(options: readonly ResourceChoice[]): string[] {
  return options.filter((option) => option.defaultEnabled !== false).map((option) => option.id)
}
function hasDraftChanges(draft: AgentDraft, initial: AgentDraft): boolean {
  return (
    (['name', 'description', 'systemPrompt', 'model', 'temperature'] as const).some(
      (key) => draft[key] !== initial[key]
    ) ||
    draft.taskMode !== initial.taskMode ||
    resourceKeys.some(
      (key) =>
        draft[key].length !== initial[key].length ||
        draft[key].some((id) => !initial[key].includes(id))
    )
  )
}
const TOOL_SUMMARY_KEYS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'list_files',
  'search_files',
  'run_command',
  'exec_command'
])
const toolSummary = (name: string): string | undefined =>
  TOOL_SUMMARY_KEYS.has(name) ? t(`agents.toolSummary.${name}`) : undefined

function resourceSummary(option: ResourceChoice): string {
  const text =
    option.summary || option.description?.split(/[\r\n。！？]/)[0] || t('agents.binding.summaryFallback')
  const characters = Array.from(text)
  return characters.length > 90 ? characters.slice(0, 90).join('') + '…' : text
}

function ToolGroupCheckbox({
  label,
  selected,
  total,
  disabled,
  onChange
}: {
  label: string
  selected: number
  total: number
  disabled?: boolean
  onChange: (checked: boolean) => void
}): JSX.Element {
  const input = useRef<HTMLInputElement>(null)
  const mixed = selected > 0 && selected < total
  useEffect(() => {
    if (input.current) input.current.indeterminate = mixed
  }, [mixed])
  return (
    <input
      ref={input}
      type="checkbox"
      aria-label={label}
      aria-checked={mixed ? 'mixed' : selected === total}
      checked={selected === total}
      disabled={disabled}
      onChange={(event) => onChange(event.target.checked)}
    />
  )
}

function BindingGroup({
  title,
  options,
  selected,
  onToggle,
  state,
  onRetry,
  disabled,
  actions,
  onSelectGroup
}: {
  title: string
  options: ResourceChoice[]
  selected: string[]
  onToggle: (id: string) => void
  state: ResourceState
  onRetry: () => void
  disabled?: boolean
  actions?: JSX.Element
  onSelectGroup?: (ids: string[], checked: boolean) => void
}): JSX.Element {
  const t = useT()
  const [query, setQuery] = useState('')
  const [onlySelected, setOnlySelected] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [category, setCategory] = useState('')
  const categoryButtons = useRef(new Map<string, HTMLButtonElement>())
  const groupId = useId()
  // Keep missing/disabled identifiers visible so an old binding can be removed
  // even if its resource has since been deleted or its catalogue fails to load.
  const choices: ResourceChoice[] = [
    ...options,
    ...selected
      .filter((id) => !options.some((option) => option.id === id))
      .map((id) => ({
        id,
        label: id,
        description: t('agents.binding.unavailableDescription'),
        unavailable: true
      }))
  ]
  const filtered = choices.filter(
    (option) =>
      (!onlySelected || selected.includes(option.id)) &&
      `${option.label} ${option.id} ${option.description || ''}`
        .toLowerCase()
        .includes(query.trim().toLowerCase())
  )
  const filtering = Boolean(query.trim()) || onlySelected
  const groups = onSelectGroup ? groupAgentTools(choices) : []
  const filteredIds = new Set(filtered.map((option) => option.id))
  const visibleGroups = groups
    .map((group) => ({
      ...group,
      matches: group.options.filter((option) => filteredIds.has(option.id))
    }))
    .filter((group) => group.matches.length)
  // Filtering may hide the current category; show a matching one without
  // changing permissions or losing the category chosen before the search.
  const activeGroup = visibleGroups.find((group) => group.id === category) ?? visibleGroups[0]
  const panelId = `${groupId}-tools`
  const renderOption = (option: ResourceChoice): JSX.Element => (
    <div
      key={option.id}
      className={`work-agent-manager__binding-row${selected.includes(option.id) ? ' is-selected' : ''}`}
    >
      <label className="work-agent-manager__binding-option">
        <input
          type="checkbox"
          aria-label={option.label}
          checked={selected.includes(option.id)}
          disabled={disabled}
          onChange={() => onToggle(option.id)}
        />
        <span>
          <strong title={onSelectGroup ? option.id : undefined}>{option.label}</strong>
          {onSelectGroup ? (
            option.unavailable ? (
              <small>{t('agents.binding.unavailable')}</small>
            ) : null
          ) : (
            <small>
              {option.category && <em>{option.category} · </em>}
              {resourceSummary(option)}
            </small>
          )}
        </span>
      </label>
      <button
        type="button"
        className="work-agent-manager__binding-info"
        aria-label={t('agents.binding.viewDetailsAria', { label: option.label })}
        aria-expanded={expanded === option.id}
        aria-controls={`${groupId}-detail-${encodeURIComponent(option.id)}`}
        onClick={() => setExpanded((current) => (current === option.id ? null : option.id))}
      >
        <Icon name={expanded === option.id ? 'chevron-up' : 'info'} size={16} />
      </button>
      {expanded === option.id && (
        <div
          id={`${groupId}-detail-${encodeURIComponent(option.id)}`}
          className="work-agent-manager__binding-description"
        >
          <span>{option.id}</span>
          <p>{option.description || t('agents.binding.noMoreDetails')}</p>
        </div>
      )}
    </div>
  )
  return (
    <section
      className={`work-agent-manager__binding${onSelectGroup ? ' work-agent-manager__binding--tools' : ''}`}
      role="group"
      aria-label={title}
    >
      <div className="work-agent-manager__binding-heading">
        <div className="work-agent-manager__binding-title">
          <h3>{title}</h3>
          <span>
            {t('agents.binding.selectedCount', { selected: selected.length, total: choices.length })}
          </span>
        </div>
        {actions}
      </div>
      {state.error ? (
        <div className="work-agent-manager__resource-error" role="alert">
          <strong>
            {/权限|permission|forbidden|403/i.test(state.error)
              ? t('agents.binding.noPermission', { title })
              : t('agents.binding.loadFailed', { title })}
          </strong>
          <p><ErrorText message={state.error} /></p>
          <div>
            <span>{t('agents.binding.savedRetainedHint')}</span>
            <button
              type="button"
              className="btn btn--sm"
              disabled={disabled || state.loading}
              onClick={onRetry}
            >
              {t('agents.binding.retry', { title })}
            </button>
          </div>
        </div>
      ) : null}
      {state.loading ? (
        <div className="work-agent-manager__binding-empty" role="status">
          <Spinner size={14} />
          {t('agents.binding.loading', { title })}
        </div>
      ) : null}
      {choices.length ? (
        <>
          <div className="work-agent-manager__binding-toolbar">
            <div className="work-agent-manager__binding-search">
              <Icon name="search" size={15} />
              <input
                className="ui-input"
                aria-label={t('agents.binding.search', { title })}
                placeholder={t('agents.binding.search', { title })}
                value={query}
                disabled={disabled}
                onChange={(event) => {
                  setQuery(event.target.value)
                  setExpanded(null)
                }}
              />
            </div>
            <label className="work-agent-manager__selected-filter">
              <input
                type="checkbox"
                aria-label={t('agents.binding.onlySelectedAria', { title })}
                checked={onlySelected}
                disabled={disabled}
                onChange={(event) => {
                  setOnlySelected(event.target.checked)
                  setExpanded(null)
                }}
              />
              {t('agents.binding.onlySelected')}
            </label>
          </div>
          {onSelectGroup ? (
            <div className="work-agent-manager__tool-browser">
              <nav className="work-agent-manager__tool-categories" aria-label={t('agents.tools.categoriesAria')}>
                {visibleGroups.map((group, index) => {
                  const selectedTotal = group.options.filter((option) =>
                    selected.includes(option.id)
                  ).length
                  const selectedMatches = group.matches.filter((option) =>
                    selected.includes(option.id)
                  ).length
                  return (
                    <div
                      key={group.id}
                      className={`work-agent-manager__tool-category${activeGroup?.id === group.id ? ' is-current' : ''}`}
                      data-tool-category={group.id}
                      role="group"
                      aria-label={group.label}
                    >
                      <label className="work-agent-manager__tool-group-check">
                        <ToolGroupCheckbox
                          label={filtering
                            ? t('agents.tools.selectGroupMatched', { label: group.label })
                            : t('agents.tools.selectGroupAll', { label: group.label })}
                          selected={selectedMatches}
                          total={group.matches.length}
                          disabled={disabled}
                          onChange={(checked) =>
                            onSelectGroup(
                              group.matches.map((option) => option.id),
                              checked
                            )
                          }
                        />
                      </label>
                      <button
                        ref={(element) => {
                          if (element) categoryButtons.current.set(group.id, element)
                          else categoryButtons.current.delete(group.id)
                        }}
                        type="button"
                        className="work-agent-manager__tool-category-button"
                        aria-label={t('agents.tools.categoryAria', { label: group.label })}
                        aria-pressed={activeGroup?.id === group.id}
                        aria-controls={panelId}
                        onClick={() => {
                          setCategory(group.id)
                          setExpanded(null)
                        }}
                        onKeyDown={(event) => {
                          const direction = ['ArrowDown', 'ArrowRight'].includes(event.key)
                            ? 1
                            : ['ArrowUp', 'ArrowLeft'].includes(event.key)
                              ? -1
                              : 0
                          if (!direction && event.key !== 'Home' && event.key !== 'End') return
                          event.preventDefault()
                          const next =
                            visibleGroups[
                              event.key === 'Home'
                                ? 0
                                : event.key === 'End'
                                  ? visibleGroups.length - 1
                                  : (index + direction + visibleGroups.length) %
                                    visibleGroups.length
                            ]
                          setCategory(next.id)
                          setExpanded(null)
                          categoryButtons.current.get(next.id)?.focus()
                        }}
                      >
                        <span className="work-agent-manager__tool-group-title">{group.label}</span>
                        <span
                          className="work-agent-manager__tool-group-count"
                          title={filtering
                            ? t('agents.tools.groupCountTitleFiltered', {
                                selected: selectedTotal,
                                total: group.options.length,
                                matched: group.matches.length
                              })
                            : t('agents.tools.groupCountTitle', {
                                selected: selectedTotal,
                                total: group.options.length
                              })}
                        >
                          {selectedTotal}/{group.options.length}
                        </span>
                      </button>
                    </div>
                  )
                })}
              </nav>
              <section
                className="work-agent-manager__tool-panel"
                id={panelId}
                aria-label={activeGroup
                  ? t('agents.tools.listAria', { label: activeGroup.label })
                  : t('agents.tools.listAriaDefault')}
              >
                {activeGroup ? (
                  <>
                    <div className="work-agent-manager__tool-panel-heading">
                      <h4>{activeGroup.label}</h4>
                      <span>
                        {filtering
                          ? t('agents.tools.matchedCount', { count: activeGroup.matches.length })
                          : t('agents.tools.toolCount', { count: activeGroup.options.length })}
                      </span>
                    </div>
                    <div key={activeGroup.id} className="work-agent-manager__binding-list">
                      {activeGroup.matches.map(renderOption)}
                    </div>
                  </>
                ) : (
                  <div className="work-agent-manager__binding-empty">
                    {t('agents.tools.noMatch')}
                  </div>
                )}
              </section>
            </div>
          ) : (
            <div className="work-agent-manager__binding-list">
              {filtered.map(renderOption)}
              {!filtered.length ? (
                <div className="work-agent-manager__binding-empty">
                  {t('agents.binding.noMatch', { title })}
                </div>
              ) : null}
            </div>
          )}
        </>
      ) : !state.loading && !state.error ? (
        <div className="work-agent-manager__binding-empty">
          {t('agents.binding.empty', { title })}
        </div>
      ) : null}
    </section>
  )
}

interface Props {
  selectedId?: string
  locked?: boolean
  onSelect?: (agent: AgentDefinition | null) => void
  onClose?: () => void
  standalone?: boolean
  returnToTask?: boolean
  workspacePath?: string | null
  workspaceSessionId?: string | null
}

/** Composer picker and Work's full-page Agent administration share one implementation. */
export function AgentManager({
  selectedId = '',
  locked = false,
  onSelect = () => undefined,
  onClose = () => undefined,
  standalone = false,
  returnToTask = false,
  workspacePath,
  workspaceSessionId,
  newRequest = 0
}: Props & { newRequest?: number }): JSX.Element {
  const t = useT()
  const { models } = useModels()
  const [agents, setAgents] = useState<AgentDefinition[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState<AgentDraft | null>(null)
  const [query, setQuery] = useState('')
  const [reload, setReload] = useState(0)
  const [resourceReload, setResourceReload] = useState(0)
  const [resources, setResources] = useState(resourceState)
  const [tab, setTab] = useState<EditorTab>('basics')
  const [resourceTab, setResourceTab] = useState<BindingResourceKey>('skills')
  const [templateId, setTemplateId] = useState('blank')
  const loadedOnce = useRef(false)
  const templateBaseline = useRef<AgentTemplateContent>(SESSION_AGENT_TEMPLATES[0])
  const templateChanging = useRef(false)
  const editorGeneration = useRef(0)
  const initialDraft = useRef<AgentDraft | null>(null)
  const dismissing = useRef(false)
  const editorId = useId()
  const alive = useRef(true)
  const epoch = useRef(getEngineSource())
  const current = (): boolean => alive.current && epoch.current === getEngineSource()
  const nameInput = useRef<HTMLInputElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const dismissEditor = (destination: 'close' | 'list'): void => {
    if (busy || dismissing.current) return
    dismissing.current = true
    void (async () => {
      if (
        draft &&
        initialDraft.current &&
        hasDraftChanges(draft, initialDraft.current) &&
        !(await confirmDialog({
          title: t('agents.confirm.discardTitle'),
          body: t('agents.confirm.discardBody'),
          confirmText: t('agents.confirm.discardConfirm'),
          danger: true
        }))
      )
        return
      if (!current()) return
      editorGeneration.current++
      setDraft(null)
      setError(null)
      initialDraft.current = null
      if (destination === 'close') onClose()
    })().finally(() => {
      dismissing.current = false
    })
  }
  const close = (): void => dismissEditor('close')
  const returnToList = (): void => dismissEditor('list')
  const beginDraft = (): void => {
    const next = newDraft()
    editorGeneration.current++
    setTemplateId('blank')
    templateBaseline.current = SESSION_AGENT_TEMPLATES[0]
    initialDraft.current = next
    setDraft(next)
    setTab('basics')
    setResourceTab('skills')
    setError(null)
  }
  useEffect(() => { if (newRequest > 0 && !busy && !draft) beginDraft() }, [newRequest])
  const chooseTemplate = (id: string): void => {
    const template = SESSION_AGENT_TEMPLATES.find((item) => item.id === id)
    if (!template || !draft || draft.id || busy || templateChanging.current || id === templateId)
      return
    const generation = editorGeneration.current
    templateChanging.current = true
    void (async () => {
      if (
        hasAgentTemplateEdits(draft, templateBaseline.current) &&
        !(await confirmDialog({
          title: t('agents.confirm.replaceTemplateTitle'),
          body: t('agents.confirm.replaceTemplateBody', { label: template.label }),
          confirmText: t('agents.confirm.replaceTemplateConfirm')
        }))
      )
        return
      if (!current() || editorGeneration.current !== generation) return
      const content: AgentTemplateContent = {
        name: template.name,
        description: template.description,
        systemPrompt: template.systemPrompt,
        temperature: template.temperature
      }
      // Async catalogue completion may update permissions while confirmation is
      // open. Merge only template fields into the latest draft.
      setDraft((previous) => (previous && !previous.id ? { ...previous, ...content } : previous))
      templateBaseline.current = content
      setTemplateId(template.id)
      setError(null)
    })().finally(() => {
      templateChanging.current = false
    })
  }

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    if (draft) nameInput.current?.focus()
  }, [Boolean(draft)])
  useEffect(() => subscribeAgentCatalogueChanges(() => setReload((value) => value + 1)), [])
  useEffect(() => subscribeResourceCatalogueChanges(['skill', 'knowledge', 'mcp'], () => setResourceReload(value => value + 1)), [])
  useEffect(() => {
    let cancelled = false
    if (!loadedOnce.current) setLoading(true)
    setError(null)
    void requestOrThrow<AgentDefinition[] | { list?: AgentDefinition[] }>({
      method: 'GET',
      path: '/agents'
    })
      .then((result) => {
        if (!cancelled && current()) {
          loadedOnce.current = true
          setAgents(listResult(result).filter(isCustomAgent))
        }
      })
      .catch((cause) => {
        if (!cancelled && current())
          setError(cause instanceof Error ? cause.message : t('agents.error.loadListFailed'))
      })
      .finally(() => {
        if (!cancelled && current()) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [reload])

  useEffect(() => {
    if (!draft) return
    let cancelled = false
    setResources(
      (previous) =>
        Object.fromEntries(
          resourceKeys.map((key) => [key, { ...previous[key], loading: true, error: '' }])
        ) as Record<ResourceKey, ResourceState>
    )
    // Independent completion keeps a slow catalogue from blocking all other bindings.
    const workspaceQuery = sessionWorkspaceQuery(workspaceSessionId, workspacePath)
    const load = (key: ResourceKey, request: Promise<ResourceChoice[]>): void => {
      void request
        .then((options) => {
          if (cancelled || !current()) return
          setResources((previous) => ({
            ...previous,
            [key]: { options, loading: false, error: '' }
          }))
          // Empty allowedTools disables execution in the engine. A new assistant starts
          // with the engine's defaults; existing or explicitly edited limits stay intact.
          if (key === 'allowedTools') {
            const defaultTools = defaultAgentTools(options)
            // Loading engine defaults is not a user edit; restoring them should
            // also let an untouched new form close without a discard prompt.
            if (
              initialDraft.current &&
              !initialDraft.current.id &&
              !initialDraft.current.toolsInitialized
            )
              initialDraft.current = {
                ...initialDraft.current,
                allowedTools: defaultTools,
                toolsInitialized: true
              }
            setDraft((previous) =>
              previous && !previous.id && !previous.toolsInitialized
                ? {
                    ...previous,
                    allowedTools: defaultTools,
                    toolsInitialized: true
                  }
                : previous
            )
          }
        })
        .catch((cause) => {
          if (!cancelled && current())
            setResources((previous) => ({
              ...previous,
              [key]: {
                ...previous[key],
                loading: false,
                error: cause instanceof Error ? cause.message : t('agents.error.loadResourceFailed')
              }
            }))
        })
    }
    // Management IDs are path hashes; execution resolves a skill by its name.
    load(
      'skills',
      workspaceQuery.then(query => requestOrThrow<{
        list?: Array<{ id?: string; name: string; description?: string; enabled?: boolean }>
      }>({
        method: 'GET',
        path: '/skills',
        query
      })).then((result) =>
        (result.list ?? [])
          .filter((item) => item.enabled !== false)
          .map((item) => ({ id: item.name, label: item.name, description: item.description }))
      )
    )
    load(
      'mcpServers',
      workspaceQuery.then(query => requestOrThrow<
        | Array<{ id: string; name?: string; description?: string; enabled?: boolean }>
        | { list?: Array<{ id: string; name?: string; description?: string; enabled?: boolean }> }
      >({
        method: 'GET',
        path: '/mcp/servers',
        query
      })).then((result) =>
        listResult(result)
          .filter((item) => item.enabled !== false)
          .map((item) => ({
            id: item.id,
            label: item.name || item.id,
            description: item.description
          }))
      )
    )
    load(
      'knowledgeBases',
      listKnowledgeBases().then((result) =>
        result.map((item: KnowledgeBase) => ({
          id: item.id,
          label: item.name,
          description: item.description || t('agents.binding.documentCount', { count: item.documentCount ?? 0 })
        }))
      )
    )
    load(
      'allowedTools',
      workspaceQuery.then(query => requestOrThrow<
        | Array<{
            name: string
            displayName?: string
            description?: string
            source?: string
            defaultEnabled?: boolean
          }>
        | {
            list?: Array<{
              name: string
              displayName?: string
              description?: string
              source?: string
              defaultEnabled?: boolean
            }>
          }
      >({
        method: 'GET',
        path: '/tools',
        toolProfile: 'general',
        query
      })).then((result) =>
        visibleAgentToolCatalogue(listResult(result))
          .filter((item) => !isTaskPlanControl(item.name))
          .map((item) => ({
            id: item.name,
            label: item.displayName || toolDisplayName(item.name),
            description: item.description,
            summary: toolSummary(item.name),
            source: item.source,
            category: `${item.name.startsWith('mcp_') ? t('agents.tools.sourceMcp') : item.source === 'skill' ? t('agents.tools.sourceSkill') : t('agents.tools.sourceBuiltin')}${item.defaultEnabled === false ? t('agents.tools.onDemandSuffix') : ''}`,
            defaultEnabled: item.defaultEnabled
          }))
      )
    )
    return () => {
      cancelled = true
    }
  }, [Boolean(draft), resourceReload, workspacePath, workspaceSessionId])

  const edit = async (agent: AgentDefinition): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const result = await requestOrThrow<AgentDefinition>({
        method: 'GET',
        path: `/agents/${encodeURIComponent(agent.id)}`
      })
      if (current()) {
        const next: AgentDraft = {
          id: result.id,
          name: result.name,
          description: result.description ?? '',
          systemPrompt: result.systemPrompt ?? '',
          model: result.model ?? '',
          temperature: result.temperature == null ? '' : String(result.temperature),
          taskMode: loadAgentTaskMode(result.id),
          skills: result.skills ?? [],
          mcpServers: result.mcpServers ?? [],
          knowledgeBases: result.knowledgeBases ?? [],
          allowedTools: [
            ...new Set((result.allowedTools ?? []).map(canonicalAgentToolName))
          ].filter((name) => !isTaskPlanControl(name)),
          toolsInitialized: true
        }
        initialDraft.current = next
        editorGeneration.current++
        setDraft(next)
        setTab('basics')
        setResourceTab('skills')
      }
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : t('agents.error.loadConfigFailed'))
    } finally {
      if (current()) setBusy(false)
    }
  }

  const save = async (): Promise<void> => {
    if (!draft || busy) return
    if (!draft.name.trim()) {
      setError(t('agents.error.nameRequired'))
      setTab('basics')
      requestAnimationFrame(() => nameInput.current?.focus())
      return
    }
    const temperature = draft.temperature.trim() ? Number(draft.temperature) : undefined
    if (
      temperature !== undefined &&
      (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)
    ) {
      setError(t('agents.error.invalidTemperature'))
      setTab('basics')
      return
    }
    if (!draft.toolsInitialized) {
      setError(t('agents.error.toolsNotReady'))
      setTab('tools')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const result = await requestOrThrow<AgentDefinition>({
        method: draft.id ? 'PUT' : 'POST',
        path: draft.id ? `/agents/${encodeURIComponent(draft.id)}` : '/agents',
        body: {
          name: draft.name.trim(),
          description: draft.description.trim(),
          systemPrompt: draft.systemPrompt,
          model: draft.model,
          temperature,
          skills: draft.skills,
          mcpServers: draft.mcpServers,
          knowledgeBases: draft.knowledgeBases,
          allowedTools: draft.allowedTools
        }
      })
      if (!current()) return
      saveAgentTaskMode(result.id, draft.taskMode)
      setAgents((previous) => [...previous.filter((item) => item.id !== result.id), result])
      editorGeneration.current++
      setDraft(null)
      initialDraft.current = null
      notifySessionAgentsChanged()
      toast.success(t('agents.toast.saved', { name: result.name }))
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : t('agents.error.saveFailed'))
    } finally {
      if (current()) setBusy(false)
    }
  }

  const remove = async (agent: AgentDefinition): Promise<void> => {
    if (busy || (locked && agent.id === selectedId)) return
    if (
      !(await confirmDialog({
        title: t('agents.action.deleteAgent'),
        body: t('agents.confirm.deleteBody', { name: agent.name }),
        confirmText: t('agents.confirm.deleteConfirm'),
        danger: true
      })) ||
      !current()
    )
      return
    setBusy(true)
    setError(null)
    try {
      await requestOrThrow({ method: 'DELETE', path: `/agents/${encodeURIComponent(agent.id)}` })
      if (!current()) return
      setAgents((previous) => previous.filter((item) => item.id !== agent.id))
      if (agent.id === selectedId) onSelect(null)
      notifySessionAgentsChanged()
      toast.success(t('agents.toast.deleted', { name: agent.name }))
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : t('agents.error.deleteFailed'))
    } finally {
      if (current()) setBusy(false)
    }
  }

  const filtered = useMemo(
    () =>
      agents.filter((item) =>
        `${item.name} ${item.description ?? ''}`.toLowerCase().includes(query.trim().toLowerCase())
      ),
    [agents, query]
  )
  const updateDraft = (patch: Partial<AgentDraft>): void => {
    setDraft((previous) => (previous ? { ...previous, ...patch } : previous))
  }

  const editor = draft ? (
    <form
      className="work-agent-manager__form"
      aria-busy={busy}
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault()
          event.stopPropagation()
          void save()
        }
      }}
    >
      <div
        className="work-agent-manager__tabs"
        role="tablist"
        aria-label={t('agents.tabs.ariaLabel')}
        onKeyDown={(event) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
          event.preventDefault()
          const tabs: EditorTab[] = ['basics', 'resources', 'tools']
          const index =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? 2
                : (tabs.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : 2)) % 3
          setTab(tabs[index])
          event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index]?.focus()
        }}
      >
        {(
          [
            ['basics', t('agents.tabs.basics')],
            ['resources', t('agents.tabs.resources')],
            ['tools', t('agents.tabs.tools')]
          ] as const
        ).map(([key, label]) => (
          <button
            type="button"
            key={key}
            id={`${editorId}-${key}-tab`}
            role="tab"
            aria-selected={tab === key}
            aria-controls={`${editorId}-panel`}
            tabIndex={tab === key ? 0 : -1}
            className={tab === key ? 'is-selected' : ''}
            onClick={() => setTab(key)}
          >
            {label}
            {key === 'resources' ? (
              <small>
                {draft.skills.length + draft.mcpServers.length + draft.knowledgeBases.length}
              </small>
            ) : key === 'tools' ? (
              <small>{draft.allowedTools.length}</small>
            ) : null}
            {(
              key === 'resources'
                ? bindingResourceKeys.some((resource) => resources[resource].error)
                : key === 'tools' && resources.allowedTools.error
            ) ? (
              <span
                className="work-agent-manager__tab-warning"
                title={t('agents.tabs.partialLoadFailed')}
                aria-label={t('agents.tabs.partialLoadFailed')}
              >
                <Icon name="alert-circle" size={12} />
              </span>
            ) : null}
          </button>
        ))}
      </div>
      <div
        className={`work-agent-manager__editor-scroll work-agent-manager__editor-scroll--${tab === 'basics' ? 'basics' : 'catalogue'}`}
        role="tabpanel"
        id={`${editorId}-panel`}
        aria-labelledby={`${editorId}-${tab}-tab`}
        key={tab}
      >
        {tab === 'basics' ? (
          <div className="work-agent-manager__basics">
            {!draft.id ? (
              <div className="work-agent-manager__template">
                <div className="work-agent-manager__section-title">
                  <h2>{t('agents.form.templateTitle')}</h2>
                  <p>{t('agents.form.templateSubtitle')}</p>
                </div>
                <Select
                  ariaLabel={t('agents.form.templateAria')}
                  className="work-agent-manager__template-select"
                  panelClassName="work-agent-manager__template-panel"
                  width={280}
                  value={templateId}
                  onChange={chooseTemplate}
                  disabled={busy}
                  options={SESSION_AGENT_TEMPLATES.map((template) => ({
                    value: template.id,
                    label: template.label,
                    description: template.description || t('agents.template.blank.descriptionFallback')
                  }))}
                />
              </div>
            ) : null}
            <section className="work-agent-manager__form-section">
              <div className="work-agent-manager__section-title">
                <h2>{t('agents.form.identityTitle')}</h2>
              </div>
              <div className="work-agent-manager__field-row">
                <label>
                  {t('agents.form.nameLabel')}
                  <input
                    className="ui-input"
                    ref={nameInput}
                    aria-required="true"
                    aria-invalid={error === t('agents.error.nameRequired')}
                    value={draft.name}
                    maxLength={100}
                    disabled={busy}
                    onChange={(event) => updateDraft({ name: event.target.value })}
                    placeholder={t('agents.form.namePlaceholder')}
                  />
                </label>
                <label>
                  {t('agents.form.descriptionLabel')}
                  <input
                    className="ui-input"
                    value={draft.description}
                    disabled={busy}
                    maxLength={500}
                    onChange={(event) => updateDraft({ description: event.target.value })}
                    placeholder={t('agents.form.descriptionPlaceholder')}
                  />
                </label>
              </div>
              <label>
                {t('agents.form.systemPromptLabel')}
                <textarea
                  className="ui-input"
                  value={draft.systemPrompt}
                  disabled={busy}
                  rows={14}
                  onChange={(event) => updateDraft({ systemPrompt: event.target.value })}
                  placeholder={t('agents.form.systemPromptPlaceholder')}
                />
              </label>
            </section>
            <section className="work-agent-manager__form-section">
              <div className="work-agent-manager__section-title">
                <h2>{t('agents.form.modelSectionTitle')}</h2>
              </div>
              <div className="work-agent-manager__form-grid">
                <div className="work-agent-manager__model">
                  <span>{t('agents.form.modelLabel')}</span>
                  <Select
                    ariaLabel={t('agents.form.modelAria')}
                    value={draft.model}
                    onChange={(model) => updateDraft({ model })}
                    disabled={busy}
                    panelClassName="work-agent-manager__model-panel"
                    options={[
                      { value: '', label: t('agents.model.useTaskModel') },
                      ...models.filter(model => isSelectableModel(model) && isChatModel(model)).map((model) => ({
                        value: model.id,
                        label: model.displayName || model.modelId
                      })),
                      ...(draft.model && !models.some((model) => model.id === draft.model)
                        ? [{ value: draft.model, label: draft.model }]
                        : [])
                    ]}
                  />
                </div>
                <label>
                  {t('agents.form.temperatureLabel')}
                  <input
                    className="ui-input"
                    type="number"
                    step="0.1"
                    min="0"
                    max="2"
                    inputMode="decimal"
                    value={draft.temperature}
                    disabled={busy}
                    onChange={(event) => updateDraft({ temperature: event.target.value })}
                    placeholder={t('agents.form.temperaturePlaceholder')}
                  />
                </label>
              </div>
              <p className="work-agent-manager__hint">
                {t('agents.form.temperatureHint')}
              </p>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, cursor: busy ? 'default' : 'pointer' }}>
                <input
                  type="checkbox"
                  checked={draft.taskMode}
                  disabled={busy}
                  onChange={(event) => updateDraft({ taskMode: event.target.checked })}
                />
                <span>{t('agents.form.taskModeLabel')}</span>
              </label>
              <p className="work-agent-manager__hint">
                {t('agents.form.taskModeHint')}
              </p>
            </section>
          </div>
        ) : tab === 'resources' ? (
          <>
            <div className="work-agent-manager__section-title">
              <h2>{t('agents.form.resourcesTitle')}</h2>
              <p>{t('agents.form.resourcesSubtitle')}</p>
            </div>
            <div
              className="work-agent-manager__resource-nav"
              role="tablist"
              aria-label={t('agents.form.resourceTabsAria')}
              onKeyDown={(event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
                event.preventDefault()
                const count = bindingResourceKeys.length
                const index =
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? count - 1
                      : (bindingResourceKeys.indexOf(resourceTab) +
                          (event.key === 'ArrowRight' ? 1 : count - 1)) %
                        count
                setResourceTab(bindingResourceKeys[index])
                event.currentTarget
                  .querySelectorAll<HTMLButtonElement>('[role="tab"]')
                  [index]?.focus()
              }}
            >
              {bindingResourceKeys.map((key) => {
                const selectedCount = draft[key].length
                const totalCount =
                  resources[key].options.length +
                  draft[key].filter(
                    (id) => !resources[key].options.some((option) => option.id === id)
                  ).length
                return (
                  <button
                    type="button"
                    key={key}
                    id={`${editorId}-resource-${key}-tab`}
                    role="tab"
                    aria-selected={resourceTab === key}
                    aria-controls={`${editorId}-resource-panel`}
                    tabIndex={resourceTab === key ? 0 : -1}
                    className={resourceTab === key ? 'is-selected' : ''}
                    onClick={() => setResourceTab(key)}
                  >
                    {resourceLabel(key)}
                    <small>
                      {selectedCount}/{totalCount}
                    </small>
                    {resources[key].error ? (
                      <span
                        className="work-agent-manager__tab-warning"
                        title={t('agents.binding.loadFailed', { title: resourceLabel(key) })}
                        aria-label={t('agents.binding.loadFailed', { title: resourceLabel(key) })}
                      >
                        <Icon name="alert-circle" size={12} />
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
            <div
              className="work-agent-manager__resource-panel"
              role="tabpanel"
              id={`${editorId}-resource-panel`}
              aria-labelledby={`${editorId}-resource-${resourceTab}-tab`}
            >
              <BindingGroup
                key={resourceTab}
                title={resourceLabel(resourceTab)}
                options={resources[resourceTab].options}
                selected={draft[resourceTab]}
                onToggle={(id) => updateDraft({ [resourceTab]: toggle(draft[resourceTab], id) })}
                state={resources[resourceTab]}
                onRetry={() => setResourceReload((value) => value + 1)}
                disabled={busy}
              />
            </div>
          </>
        ) : (
          <BindingGroup
            title={t('agents.resource.allowedTools')}
            actions={
              (() => {
                const availableIds = resources.allowedTools.options.map((option) => option.id)
                const workTools = defaultAgentTools(resources.allowedTools.options)
                const canApplyPreset =
                  !busy &&
                  !resources.allowedTools.loading &&
                  !resources.allowedTools.error &&
                  availableIds.length > 0
                const isWorkActive =
                  canApplyPreset && matchesToolSelection(draft.allowedTools, workTools)
                const isAllActive =
                  !busy &&
                  !resources.allowedTools.loading &&
                  availableIds.length > 0 &&
                  availableIds.every((id) => draft.allowedTools.includes(id))
                const isChatOnlyActive = draft.allowedTools.length === 0
                return (
                  <div className="work-agent-manager__tool-actions" aria-label={t('agents.tools.actionsAria')}>
                    <button
                      type="button"
                      className={`btn btn--sm${isWorkActive ? ' is-active' : ''}`}
                      aria-label={t('agents.tools.useWorkToolsAria')}
                      aria-pressed={isWorkActive}
                      title={t('agents.tools.restoreWorkToolsTitle', { count: workTools.length })}
                      disabled={!canApplyPreset}
                      onClick={() =>
                        updateDraft({
                          allowedTools: workTools,
                          toolsInitialized: true
                        })
                      }
                    >
                      Aether Work
                    </button>
                    {AGENT_TOOL_PRESETS.map((preset) => {
                      const presetTools = resolveAgentToolPreset(preset, availableIds)
                      const isPresetActive =
                        canApplyPreset &&
                        presetTools.length > 0 &&
                        matchesToolSelection(draft.allowedTools, presetTools)
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          className={`btn btn--sm${isPresetActive ? ' is-active' : ''}`}
                          aria-pressed={isPresetActive}
                          title={t('agents.tools.presetTitle', {
                            label: preset.label,
                            count: presetTools.length,
                            description: preset.description
                          })}
                          disabled={!canApplyPreset || presetTools.length === 0}
                          onClick={() =>
                            updateDraft({
                              allowedTools: presetTools,
                              toolsInitialized: true
                            })
                          }
                        >
                          {preset.label}
                        </button>
                      )
                    })}
                    <span className="work-agent-manager__tool-divider" aria-hidden="true" />
                    <button
                      type="button"
                      className={`btn btn--sm${isAllActive ? ' is-active' : ''}`}
                      aria-pressed={isAllActive}
                      disabled={
                        busy || resources.allowedTools.loading || !availableIds.length
                      }
                      onClick={() =>
                        updateDraft({
                          allowedTools: [...new Set([...draft.allowedTools, ...availableIds])],
                          toolsInitialized: true
                        })
                      }
                    >
                      {t('agents.tools.selectAll')}
                    </button>
                    <button
                      type="button"
                      className={`btn btn--sm${isChatOnlyActive ? ' is-active' : ''}`}
                      aria-pressed={isChatOnlyActive}
                      disabled={busy}
                      onClick={() => updateDraft({ allowedTools: [], toolsInitialized: true })}
                    >
                      {t('agents.tools.chatOnly')}
                    </button>
                  </div>
                )
              })()
            }
            options={resources.allowedTools.options}
            selected={draft.allowedTools}
            onToggle={(id) =>
              updateDraft({
                allowedTools: toggle(draft.allowedTools, id),
                toolsInitialized: true
              })
            }
            onSelectGroup={(ids, checked) =>
              setDraft((current) =>
                current
                  ? {
                      ...current,
                      allowedTools: selectAgentToolGroup(current.allowedTools, ids, checked),
                      toolsInitialized: true
                    }
                  : current
              )
            }
            state={resources.allowedTools}
            onRetry={() => setResourceReload((value) => value + 1)}
            disabled={busy}
          />
        )}
      </div>
    </form>
  ) : (
    <>
      {locked && (
        <p className="work-agent-manager__hint">
          {t('agents.list.lockedHint')}
        </p>
      )}
      <div className="work-agent-manager__toolbar">
        <div className="work-agent-manager__search">
          <Icon name="search" size={15} />
          <input
            ref={searchInput}
            className="ui-input ui-input--compact"
            aria-label={t('agents.list.searchPlaceholder')}
            placeholder={t('agents.list.searchPlaceholder')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <button type="button" className="btn btn--primary" disabled={busy} onClick={beginDraft}>
          <Icon name="plus" size={15} />
          {t('agents.action.newAgent')}
        </button>
      </div>
      {loading ? (
        <div className="work-agent-manager__skeleton" role="status" aria-label={t('agents.list.loadingAria')}>
          {[0, 1, 2].map((row) => (
            <div key={row} className="work-agent-manager__skeleton-row">
              <span className="work-agent-manager__skeleton-avatar" />
              <span className="work-agent-manager__skeleton-lines">
                <span />
                <span />
              </span>
            </div>
          ))}
        </div>
      ) : (
        <div className="work-agent-manager__groups">
          <section className="work-agent-manager__group" aria-label={t('agents.list.groupMine')}>
            <h3 className="work-agent-manager__group-title">
              {query ? t('agents.list.groupSearch') : t('agents.list.groupMine')}
              <span>{filtered.length}</span>
            </h3>
            {filtered.length ? (
              <ul className="work-agent-manager__list" aria-label={t('agents.list.availableAria')}>
                {filtered.map((agent) => (
                  <li key={agent.id} className={selectedId === agent.id ? 'is-selected' : ''}>
                    <button
                      type="button"
                      className="work-agent-manager__choose"
                      disabled={busy}
                      onClick={() => (standalone || locked ? void edit(agent) : onSelect(agent))}
                      aria-label={standalone || locked
                        ? t('agents.list.editAgentAria', { name: agent.name })
                        : t('agents.list.useAgentAria', { name: agent.name })}
                    >
                      <span className="work-agent-manager__avatar">
                        <Icon name="account-outline" size={18} />
                      </span>
                      <span className="work-agent-manager__agent-copy">
                        <strong className="work-agent-manager__agent-name">{agent.name}</strong>
                        <small
                          className="work-agent-manager__agent-description"
                          title={agent.description}
                        >
                          {agent.description || t('agents.list.defaultDescription')}
                        </small>
                        <span className="work-agent-manager__agent-meta">
                          <span>
                            {agent.model
                              ? models.find((model) => model.id === agent.model)?.displayName ||
                                agent.model
                              : t('agents.model.useTaskModel')}
                          </span>
                          <span>
                            {agent.allowedTools?.length
                              ? t('agents.tools.toolCount', { count: agent.allowedTools.length })
                              : t('agents.tools.chatOnly')}
                          </span>
                        </span>
                      </span>
                      {selectedId === agent.id ? (
                        <span className="work-agent-manager__picked" aria-label={t('agents.list.selectedAria')}>
                          <Icon name="check" size={14} />
                        </span>
                      ) : null}
                    </button>
                    <div className="work-agent-manager__actions">
                      {standalone ? (
                        <button
                          type="button"
                          className="btn btn--sm"
                          aria-label={t('agents.list.useAgentAria', { name: agent.name })}
                          disabled={busy || locked}
                          onClick={() => onSelect(agent)}
                        >
                          {t('agents.list.useButton')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        aria-label={t('agents.list.editAgentAria', { name: agent.name })}
                        title={t('agents.action.editAgent')}
                        disabled={busy}
                        onClick={() => void edit(agent)}
                      >
                        <Icon name="pencil" size={14} />
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        aria-label={t('agents.list.deleteAgentAria', { name: agent.name })}
                        title={t('agents.action.deleteAgent')}
                        disabled={busy || (locked && selectedId === agent.id)}
                        onClick={() => void remove(agent)}
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="work-agent-manager__empty">
                <span className="work-agent-manager__empty-icon">
                  <Icon name="account-outline" size={28} />
                </span>
                <strong>{query ? t('agents.list.emptySearchTitle') : t('agents.list.emptyTitle')}</strong>
                <p>
                  {query
                    ? t('agents.list.emptySearchHint')
                    : t('agents.list.emptyHint')}
                </p>
                {!query ? (
                  <button
                    type="button"
                    className="btn btn--primary"
                    disabled={busy}
                    onClick={beginDraft}
                  >
                    <Icon name="plus" size={15} />
                    {t('agents.action.newAgent')}
                  </button>
                ) : null}
              </div>
            )}
          </section>
        </div>
      )}
    </>
  )

  const footer = draft ? (
    <>
      <span className="work-agent-manager__footer-note">
        {busy ? t('agents.footer.saving') : t('agents.footer.saveShortcut')}
      </span>
      <button type="button" className="btn" disabled={busy} onClick={returnToList}>
        {t('agents.action.cancel')}
      </button>
      <button
        type="button"
        className="btn btn--primary"
        disabled={busy}
        onClick={() => void save()}
      >
        {busy ? <Spinner /> : null}{t('agents.action.saveAgent')}
      </button>
    </>
  ) : (
    <button type="button" className="btn" disabled={busy} onClick={close}>
      {t('agents.action.done')}
    </button>
  )
  const content = (
    <div
      className="work-agent-manager__content"
      onKeyDown={(event) => {
        if (!draft && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault()
          event.stopPropagation()
          searchInput.current?.focus()
          searchInput.current?.select()
        }
      }}
    >
      {error ? (
        <div className="work-agent-manager__error" role="alert">
          <span><ErrorText message={error} /></span>
          <div className="ui-inline-notice__actions">
            {!draft ? (
              <button
                type="button"
                className="btn btn--sm"
                disabled={busy || loading}
                onClick={() => setReload((value) => value + 1)}
              >
                {t('agents.action.retry')}
              </button>
            ) : null}
            <DismissButton onDismiss={() => setError('')} />
          </div>
        </div>
      ) : null}
      {editor}
    </div>
  )
  if (standalone)
    return (
      <div className="work-agent-manager-page">
        <header className="work-agent-manager-page__header">
          <div className="work-agent-manager-page__header-main">
            {draft ? (
              <button
                type="button"
                className="btn btn--sm work-agent-manager-page__back"
                disabled={busy}
                onClick={returnToList}
                aria-label={t('agents.action.backToListAria')}
              >
                <Icon name="chevron-left" size={15} />
                {t('agents.action.back')}
              </button>
            ) : null}
            <div>
              <h1>{draft ? (draft.id ? t('agents.action.editAgent') : t('agents.action.newAgent')) : 'Agent'}</h1>
              <p>
                {draft ? draft.name || t('agents.page.editSubtitleFallback') : t('agents.page.countSubtitle', { count: agents.length })}
              </p>
            </div>
          </div>
          {!draft ? (
            <div className="work-agent-manager__header-actions">
              {returnToTask ? (
                <button type="button" className="btn" disabled={busy} onClick={onClose}>
                  {t('agents.action.returnToTask')}
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy}
                onClick={beginDraft}
              >
                <Icon name="plus" size={15} />
                {t('agents.action.newAgent')}
              </button>
            </div>
          ) : null}
        </header>
        <div className="work-agent-manager work-agent-manager--page">
          {content}
          {draft ? <footer className="work-agent-manager__page-footer">{footer}</footer> : null}
        </div>
      </div>
    )
  return (
    <Dialog
      title={draft ? (draft.id ? t('agents.action.editAgent') : t('agents.action.newAgent')) : t('agents.dialog.customTitle')}
      width={720}
      className={`work-agent-manager${draft ? ' work-agent-manager--editing' : ''}`}
      // Keep the editor underneath the discard sheet until a choice is made.
      open={draft ? true : undefined}
      closeDisabled={busy}
      onClose={close}
      footer={footer}
    >
      {content}
    </Dialog>
  )
}
