import { t } from '@renderer/core/i18n'
import type { PendingInteraction } from '../../core/engine/pending'
import type { PermissionField, PermissionPresentation } from '../interactions/permission-presentation'
import { permissionValueNode } from '../interactions/permission-value-tree'
import { compactPluginPermission } from './plugin-compact-permission'

// Protocol literals emitted by the engine approval message; kept verbatim for regex parsing.
const PROTOCOL_PLUGIN_ACTIONS = {
  plugin_create: '创建插件',
  plugin_update: '编辑插件',
  plugin_publish: '发布插件',
  plugin_set_enabled: '启停插件',
  plugin_delete: '删除插件',
  plugin_test: '测试插件',
  plugin_import_install: '安装插件'
} as const
type PluginAction = keyof typeof PROTOCOL_PLUGIN_ACTIONS

function pluginActionLabel(action: PluginAction): string {
  switch (action) {
    case 'plugin_create': return t('plugins.compactPermission.action.create')
    case 'plugin_update': return t('plugins.compactPermission.action.update')
    case 'plugin_publish': return t('plugins.compactPermission.action.publish')
    case 'plugin_set_enabled': return t('plugins.compactPermission.action.setEnabled')
    case 'plugin_delete': return t('plugins.common.deletePlugin')
    case 'plugin_test': return t('plugins.permissionPresentation.action.test')
    case 'plugin_import_install': return t('plugins.permissionPresentation.action.importInstall')
  }
}
interface PluginTool {
  name: string
  description: string
  entry: string
  inputSchema: Record<string, unknown>
}
interface PluginManifest {
  apiVersion: 1
  id: string
  name: string
  description: string
  version: string
  runtime: 'node'
  tools: PluginTool[]
}
interface PreparedPluginOperation extends Record<string, unknown> {
  input: Record<string, unknown>
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
function nonempty(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim())
}
function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
function manifest(value: unknown): value is PluginManifest {
  const data = record(value)
  return Boolean(
    data &&
    data.apiVersion === 1 &&
    nonempty(data.id) &&
    nonempty(data.name) &&
    nonempty(data.version) &&
    typeof data.description === 'string' &&
    data.runtime === 'node' &&
    Array.isArray(data.tools) &&
    data.tools.every((value) => {
      const tool = record(value)
      return (
        tool &&
        nonempty(tool.name) &&
        typeof tool.description === 'string' &&
        nonempty(tool.entry) &&
        record(tool.inputSchema)
      )
    })
  )
}

// These checks recognize displayable data, not execution policy. The engine
// owns validation and approval; unknown extensions remain in the complete raw text.
function validInput(
  action: PluginAction,
  input: Record<string, unknown>,
  prepared: boolean
): boolean {
  if (action === 'plugin_create' || action === 'plugin_update') {
    const files = record(input.files)
    if (
      !manifest(input.manifest) ||
      !files ||
      !Object.values(files).every((value) => typeof value === 'string')
    )
      return false
    if (action === 'plugin_create') return true
    return nonempty(input.id) && input.id === input.manifest.id && revision(input.expectedRevision)
  }
  if (action === 'plugin_import_install') return nonempty(input.jobId)
  if (!nonempty(input.id)) return false
  if (action === 'plugin_publish') return revision(input.expectedRevision)
  if (action === 'plugin_set_enabled') return typeof input.enabled === 'boolean'
  if (action === 'plugin_test') {
    if (!(input.revision === undefined ? !prepared : revision(input.revision))) return false
    if (Object.hasOwn(input, 'cases')) {
      return !Object.hasOwn(input, 'tool') && !Object.hasOwn(input, 'args') && Array.isArray(input.cases) && input.cases.length >= 1 && input.cases.length <= 20 && input.cases.every(value => {
        const example = record(value)
        return example && nonempty(example.tool) && Boolean(record(example.args)) && (example.name === undefined || nonempty(example.name))
      })
    }
    return nonempty(input.tool) && Boolean(record(input.args))
  }
  return true
}

function preparedOperation(
  question: string,
  action: PluginAction
): PreparedPluginOperation | undefined {
  const text = question.trim().replace(/^安全策略拦截了此操作，是否允许执行？\r?\n原因：/, '')
  const match = new RegExp(
    `^${PROTOCOL_PLUGIN_ACTIONS[action]}确认\\r?\\n\\r?\\n([\\s\\S]+)\\r?\\n\\r?\\n确认后执行以上操作。$`
  ).exec(text)
  if (!match) return undefined
  try {
    const operation = record(JSON.parse(match[1]))
    const input = record(operation?.input)
    if (
      !operation ||
      operation.version !== 1 ||
      !nonempty(operation.tenantId) ||
      operation.action !== action ||
      !input ||
      !validInput(action, input, true)
    )
      return undefined
    if (operation.expectedRevision !== undefined && !revision(operation.expectedRevision))
      return undefined
    if (
      operation.expectedUpdatedAt !== undefined &&
      (typeof operation.expectedUpdatedAt !== 'number' ||
        !Number.isFinite(operation.expectedUpdatedAt))
    )
      return undefined
    if (
      (action === 'plugin_update' || action === 'plugin_publish') &&
      operation.expectedRevision !== undefined &&
      operation.expectedRevision !== input.expectedRevision
    )
      return undefined
    return { ...operation, input }
  } catch {
    return undefined
  }
}

function fact(facts: PermissionField[], label: string, value: unknown): void {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    facts.push({ label, value: String(value) })
}

function importSections(
  presentation: PermissionPresentation,
  operation: PreparedPluginOperation
): void {
  const source = record(operation.source)
  if (source) {
    const labels: Record<string, string> = {
      type: t('plugins.permissionPresentation.source.type'),
      path: t('plugins.permissionPresentation.source.path'),
      repository: t('plugins.permissionPresentation.source.repository'),
      url: t('plugins.permissionPresentation.source.url'),
      requestedRef: t('plugins.permissionPresentation.source.requestedRef'),
      subdirectory: t('plugins.permissionPresentation.source.subdirectory'),
      format: t('plugins.permissionPresentation.source.format'),
      adapter: t('plugins.permissionPresentation.source.adapter'),
      resolvedCommit: t('plugins.permissionPresentation.source.resolvedCommit'),
      archiveSha256: t('plugins.permissionPresentation.source.archiveSha256'),
      importJobId: t('plugins.permissionPresentation.source.importJobId')
    }
    const sourceTypes: Record<string, string> = {
      local: t('plugins.permissionPresentation.sourceType.local'),
      zip: t('plugins.permissionPresentation.sourceType.zip'),
      github: 'GitHub'
    }
    const facts: PermissionField[] = []
    for (const [key, value] of Object.entries(source)) {
      if (Object.hasOwn(labels, key))
        fact(
          facts,
          labels[key],
          key === 'type' && typeof value === 'string' ? (sourceTypes[value] ?? value) : value
        )
    }
    if (facts.length) presentation.sections.push({ id: 'plugin-source', label: t('plugins.permissionPresentation.source.sectionLabel'), facts })
  }
  if (Array.isArray(operation.requirements)) {
    const facts: PermissionField[] = []
    for (const entry of operation.requirements) {
      const requirement = record(entry)
      if (!requirement) continue
      fact(facts, t('plugins.permissionPresentation.deps.manager'), requirement.type)
      const packages = record(requirement.packages)
      if (packages)
        for (const [name, version] of Object.entries(packages)) fact(facts, name, version)
      if (requirement.scripts === 'disabled') fact(facts, t('plugins.permissionPresentation.deps.scripts'), t('plugins.permissionPresentation.deps.scriptsDisabled'))
      else fact(facts, t('plugins.permissionPresentation.deps.scripts'), requirement.scripts)
    }
    if (facts.length)
      presentation.sections.push({ id: 'plugin-dependencies', label: t('plugins.permissionPresentation.deps.sectionLabel'), facts })
  }
}

/** Only exact builtin management identities opt into the plugin approval layout. */
export function pluginPermissionPresentation(
  pending: PendingInteraction,
  base: PermissionPresentation
): PermissionPresentation | undefined {
  if (!Object.hasOwn(PROTOCOL_PLUGIN_ACTIONS, pending.toolName)) return undefined
  const compact = compactPluginPermission(pending, base)
  if (compact) return compact
  const action = pending.toolName as PluginAction
  const operation = preparedOperation(pending.question, action)
  const args = record(pending.args)
  const input = operation?.input ?? (args && validInput(action, args, false) ? args : undefined)
  const title = pluginActionLabel(action)
  const result: PermissionPresentation = {
    ...base,
    kind: 'plugin',
    title,
    confirmLabel: title,
    destructive: action === 'plugin_delete',
    fields: [],
    sections: []
  }
  if (!input) return result
  const details: PermissionField[] = []
  if (action === 'plugin_create' || action === 'plugin_update') {
    const config = input.manifest
    if (!manifest(config)) return result
    result.summary = config.name
    result.fields.push(
      { label: t('plugins.common.purpose'), value: config.description },
      { label: t('plugins.common.version'), value: config.version },
      { label: t('plugins.permissionPresentation.field.runtime'), value: config.runtime === 'node' ? 'Node.js' : config.runtime }
    )
    fact(details, t('plugins.compactPermission.field.pluginId'), config.id)
    fact(details, t('plugins.permissionPresentation.field.apiVersion'), config.apiVersion)
    fact(details, t('plugins.compactPermission.field.currentRevision'), operation?.expectedRevision ?? input.expectedRevision)
    result.sections.push({
      id: 'plugin-tools',
      label: t('plugins.common.tool'),
      pluginTools: config.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        entry: tool.entry,
        inputSchema: JSON.stringify(tool.inputSchema, null, 2)
      })),
      ...(!config.tools.length ? { text: t('plugins.permissionPresentation.section.noTools') } : {})
    })
    const files = Object.entries(record(input.files) ?? {}).flatMap(([path, content]) =>
      typeof content === 'string' ? [{ path, content }] : []
    )
    result.sections.push({
      id: 'plugin-files',
      label: t('plugins.permissionPresentation.section.files'),
      files,
      ...(!files.length ? { text: t('plugins.permissionPresentation.section.noFiles') } : {})
    })
  } else {
    if (nonempty(input.id)) result.summary = input.id
    fact(details, t('plugins.compactPermission.field.pluginId'), input.id)
    fact(details, t('plugins.compactPermission.field.currentRevision'), operation?.expectedRevision ?? input.expectedRevision)
    let description = ''
    if (action === 'plugin_publish') description = t('plugins.compactPermission.reason.publish')
    if (action === 'plugin_delete') description = t('plugins.permissionPresentation.desc.delete')
    if (action === 'plugin_set_enabled') {
      result.title = result.confirmLabel = input.enabled ? t('plugins.compactPermission.action.enable') : t('plugins.compactPermission.action.disable')
      description = input.enabled ? t('plugins.compactPermission.reason.enable') : t('plugins.compactPermission.reason.disable')
    }
    if (action === 'plugin_test') {
      const cases = Array.isArray(input.cases) ? input.cases : undefined
      description = cases ? t('plugins.permissionPresentation.desc.testCases', { count: cases.length }) : t('plugins.permissionPresentation.desc.testSingle')
      if (cases) fact(details, t('plugins.permissionPresentation.field.testCases'), cases.length)
      else fact(details, t('plugins.permissionPresentation.field.testTool'), input.tool)
      fact(details, t('plugins.permissionPresentation.field.testRevision'), input.revision)
      result.sections.push({
        id: 'plugin-test-args',
        label: cases ? t('plugins.permissionPresentation.section.testCases') : t('plugins.permissionPresentation.section.testArgs'),
        tree: [permissionValueNode(cases ? t('plugins.permissionPresentation.tree.cases') : t('plugins.permissionPresentation.tree.args'), cases ?? input.args)]
      })
    }
    if (action === 'plugin_import_install') {
      description = t('plugins.permissionPresentation.desc.importInstall')
      fact(details, t('plugins.permissionPresentation.source.importJobId'), input.jobId)
      if (operation) importSections(result, operation)
    }
    result.sections.unshift({ id: 'plugin-operation', label: t('plugins.permissionPresentation.section.operation'), text: description })
  }
  if (details.length)
    result.sections.push({ id: 'plugin-details', label: t('plugins.compactPermission.section.details'), facts: details })
  return result
}
