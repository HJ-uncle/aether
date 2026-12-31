import { t } from '@renderer/core/i18n'
import type { PendingInteraction } from '../../core/engine/pending'
import type { PermissionField, PermissionPresentation } from './permission-presentation'

type Data = Record<string, unknown>
// Engine preview envelopes use fixed Chinese action headings for protocol matching.
const PROTOCOL_TITLES = {
  mcp_server_create: '创建 MCP 服务器',
  mcp_server_update: '编辑 MCP 服务器',
  mcp_server_set_enabled: '启停 MCP 服务器',
  mcp_server_delete: '删除 MCP 服务器',
  mcp_server_test: '测试 MCP 连接'
} as const
type Action = keyof typeof PROTOCOL_TITLES
const TITLE_KEYS: Record<Action, string> = {
  mcp_server_create: 'interactions.mcp.title.create',
  mcp_server_update: 'interactions.mcp.title.update',
  mcp_server_set_enabled: 'interactions.mcp.title.setEnabled',
  mcp_server_delete: 'interactions.mcp.title.delete',
  mcp_server_test: 'interactions.mcp.title.test'
}
const DESCRIPTION_KEYS: Record<Action, string> = {
  mcp_server_create: 'interactions.mcp.desc.create',
  mcp_server_update: 'interactions.mcp.desc.update',
  mcp_server_set_enabled: 'interactions.mcp.desc.setEnabled',
  mcp_server_delete: 'interactions.mcp.desc.delete',
  mcp_server_test: 'interactions.mcp.desc.test'
}
function record(value: unknown): Data | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Data)
    : undefined
}
function nonempty(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim())
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}
function scope(value: unknown): boolean {
  return value === 'project' || value === 'global'
}
function configFields(value: Data): boolean {
  return Object.entries(value).every(([key, item]) => {
    if (['name', 'description', 'transportType', 'command', 'url'].includes(key))
      return typeof item === 'string'
    if (['args', 'disabledTools'].includes(key)) return strings(item)
    if (key === 'enabled') return typeof item === 'boolean'
    if (key === 'timeoutMs')
      return item === null || (typeof item === 'number' && Number.isFinite(item))
    return true
  })
}
function originalInput(args: Data | undefined, action: Action): Data | undefined {
  if (!args || !nonempty(args.id) || (args.scope !== undefined && !scope(args.scope)))
    return undefined
  if (action === 'mcp_server_create')
    return nonempty(args.transportType) && configFields(args) ? args : undefined
  if (action === 'mcp_server_update') {
    const changes = record(args.changes)
    return changes && configFields(changes) ? args : undefined
  }
  if (action === 'mcp_server_set_enabled')
    return typeof args.enabled === 'boolean' ? args : undefined
  return args
}
function view(value: unknown, id: unknown, location: unknown): Data | undefined {
  const config = record(value),
    connection = record(config?.connection)
  return config &&
    config.id === id &&
    config.scope === location &&
    typeof config.name === 'string' &&
    typeof config.description === 'string' &&
    typeof config.enabled === 'boolean' &&
    typeof config.transportType === 'string' &&
    nonempty(config.revision) &&
    strings(config.disabledTools) &&
    configFields(config) &&
    connection &&
    strings(connection.envKeys) &&
    strings(connection.headerKeys) &&
    Object.entries(connection).every(([key, item]) => {
      if (['command', 'endpoint'].includes(key)) return typeof item === 'string'
      if (key === 'argumentCount') return typeof item === 'number' && Number.isFinite(item)
      if (['hasQuery', 'hasCredentials'].includes(key)) return typeof item === 'boolean'
      return true
    })
    ? config
    : undefined
}
function prepared(question: string, action: Action): Data | undefined {
  const text = question.trim().replace(/^安全策略拦截了此操作，是否允许执行？\r?\n原因：/, '')
  const match = new RegExp(
    `^${PROTOCOL_TITLES[action]}确认\\r?\\n\\r?\\n([\\s\\S]+)\\r?\\n\\r?\\n确认后执行以上操作。$`
  ).exec(text)
  if (!match) return undefined
  try {
    const data = record(JSON.parse(match[1]))
    if (
      !data ||
      data.action !== action.slice('mcp_server_'.length) ||
      !nonempty(data.id) ||
      !scope(data.scope) ||
      !nonempty(data.configFile)
    )
      return undefined
    const before = view(data.before, data.id, data.scope),
      after = view(data.after, data.id, data.scope)
    if (action === 'mcp_server_create') return after && data.before === undefined ? data : undefined
    if (!before) return undefined
    if (action === 'mcp_server_update' || action === 'mcp_server_set_enabled')
      return after ? data : undefined
    return data.after === undefined ? data : undefined
  } catch {
    return undefined
  }
}
function display(key: string, value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (key === 'scope')
    return value === 'global'
      ? t('interactions.common.scopeGlobal')
      : value === 'project'
        ? t('interactions.common.scopeProject')
        : undefined
  if (key === 'enabled')
    return typeof value === 'boolean'
      ? value
        ? t('interactions.common.enabled')
        : t('interactions.common.disabled')
      : undefined
  if (key === 'timeoutMs')
    return value === null
      ? t('interactions.common.default')
      : typeof value === 'number'
        ? value === 0
          ? t('interactions.common.unlimited')
          : t('interactions.common.milliseconds', { value })
        : undefined
  if (strings(value)) return value.length ? value.join('\n') : t('interactions.common.none')
  if (typeof value === 'boolean')
    return value ? t('interactions.common.yes') : t('interactions.common.no')
  return typeof value === 'string' || typeof value === 'number'
    ? String(value) || t('interactions.common.empty')
    : undefined
}
const CONFIG_LABEL_KEYS: Record<string, string> = {
  name: 'interactions.field.name',
  description: 'interactions.field.description',
  transportType: 'interactions.mcp.field.transportType',
  enabled: 'interactions.mcp.field.status',
  command: 'interactions.mcp.field.command',
  args: 'interactions.mcp.field.args',
  url: 'interactions.mcp.field.url',
  timeoutMs: 'interactions.mcp.field.timeoutMs',
  disabledTools: 'interactions.mcp.field.disabledTools'
}
const CONNECTION_LABEL_KEYS: Record<string, string> = {
  command: 'interactions.mcp.field.program',
  argumentCount: 'interactions.mcp.field.argumentCount',
  endpoint: 'interactions.mcp.field.url',
  hasQuery: 'interactions.mcp.field.hasQuery',
  hasCredentials: 'interactions.mcp.field.hasCredentials',
  envKeys: 'interactions.mcp.field.envKeys',
  headerKeys: 'interactions.mcp.field.headerKeys'
}
function factsFor(config: Data, before?: Data, editing = false): PermissionField[] {
  const facts: PermissionField[] = []
  const add = (key: string, label: string, value: unknown, previous?: unknown): void => {
    // Empty optional lists add no connection detail; keep explicit removals visible.
    if (strings(value) && !value.length && (!strings(previous) || !previous.length)) return
    let formatted = display(key, value)
    const old = display(key, previous)
    // Full public snapshots omit fields removed by a transport change or timeout reset.
    if (value === undefined && old !== undefined)
      formatted =
        key === 'timeoutMs'
          ? t('interactions.common.default')
          : ['hasQuery', 'hasCredentials'].includes(key)
            ? t('interactions.common.notApplicable')
            : t('interactions.common.none')
    if (formatted === undefined) return
    facts.push({
      label,
      value: formatted,
      ...(old !== undefined && old !== formatted ? { previous: old } : {})
    })
  }
  for (const [key, labelKey] of Object.entries(CONFIG_LABEL_KEYS)) {
    if (['name', 'description'].includes(key) && (!editing || config[key] === before?.[key]))
      continue
    add(key, t(labelKey), config[key], before?.[key])
  }
  const connection = record(config.connection),
    oldConnection = record(before?.connection)
  for (const [key, labelKey] of Object.entries(CONNECTION_LABEL_KEYS))
    add(key, t(labelKey), connection?.[key], oldConnection?.[key])
  return facts
}

/** Render the engine's public MCP view; do not reconstruct hidden connection values. */
export function appendMcpPresentation(
  presentation: PermissionPresentation,
  pending: PendingInteraction
): boolean {
  if (!Object.hasOwn(PROTOCOL_TITLES, pending.toolName)) return false
  const action = pending.toolName as Action
  const preview = prepared(pending.question, action),
    args = originalInput(record(pending.args), action)
  const before = record(preview?.before),
    after = record(preview?.after)
  const input = preview ?? args
  const originalConfig =
    action === 'mcp_server_create'
      ? args
      : action === 'mcp_server_update'
        ? record(args?.changes)
        : action === 'mcp_server_set_enabled' && args
          ? { enabled: args.enabled }
          : undefined
  const config = after ?? before ?? originalConfig
  presentation.kind = 'management'
  presentation.title = presentation.confirmLabel = t(TITLE_KEYS[action])
  presentation.destructive = action === 'mcp_server_delete'
  presentation.summary = nonempty(config?.name)
    ? config.name
    : nonempty(input?.id)
      ? input.id
      : undefined
  if (nonempty(config?.description))
    presentation.fields.push({ label: t('interactions.field.description'), value: config.description })
  const enabled =
    after?.enabled ?? (action === 'mcp_server_set_enabled' ? args?.enabled : undefined)
  if (action === 'mcp_server_set_enabled' && typeof enabled === 'boolean')
    presentation.title = presentation.confirmLabel = enabled
      ? t('interactions.mcp.title.enable')
      : t('interactions.mcp.title.disable')
  const details: PermissionField[] = []
  if (nonempty(input?.id)) details.push({ label: t('interactions.mcp.field.serverId'), value: input.id })
  if (scope(input?.scope)) details.push({ label: t('interactions.field.scope'), value: display('scope', input?.scope)! })
  if (nonempty(preview?.configFile)) details.push({ label: t('interactions.mcp.field.configFile'), value: preview.configFile })
  presentation.sections.push({
    id: 'mcp-configuration',
    label: t('interactions.mcp.section.configuration'),
    text: t(DESCRIPTION_KEYS[action]),
    ...(config
      ? {
          facts: factsFor(
            config,
            action === 'mcp_server_update' || action === 'mcp_server_set_enabled'
              ? before
              : undefined,
            action === 'mcp_server_update'
          )
        }
      : {})
  })
  if (action === 'mcp_server_test' && nonempty(preview?.notice))
    presentation.sections.push({ id: 'mcp-test-notice', label: t('interactions.mcp.section.testNotice'), text: preview.notice })
  if (details.length)
    presentation.sections.push({ id: 'mcp-details', label: t('interactions.mcp.section.details'), facts: details })
  return true
}
