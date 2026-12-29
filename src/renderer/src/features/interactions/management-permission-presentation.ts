import { isValidReasoningEffort } from '@shared/reasoning-effort'
import { t } from '@renderer/core/i18n'
import type { PendingInteraction } from '../../core/engine/pending'
import type {
  PermissionField,
  PermissionPresentation,
  PermissionSection
} from './permission-presentation'
import {
  isAutomationConfiguration,
  validateAutomationJob
} from '../automations/automation-response'
import { scheduleLabel } from '../automations/automation-draft'

type Data = Record<string, unknown>
// Engine preview envelopes use fixed Chinese action headings for protocol matching.
const PROTOCOL_TITLES = {
  knowledge_create: '创建知识库',
  knowledge_update: '更新知识库',
  knowledge_delete: '删除知识库',
  knowledge_import: '导入知识文档',
  knowledge_document_update: '更新知识文档',
  knowledge_document_delete: '删除知识文档',
  skill_create: '创建技能',
  skill_update: '编辑技能',
  skill_set_enabled: '启停技能',
  skill_delete: '删除技能',
  cron_create: '创建定时任务',
  cron_update: '更新定时任务',
  cron_delete: '删除定时任务',
  plugin_deliver: '生成并交付插件',
  plugin_scaffold: '创建并验证插件'
} as const
type ToolName = keyof typeof PROTOCOL_TITLES
const TITLE_KEYS: Record<ToolName, string> = {
  knowledge_create: 'interactions.mgmt.title.knowledgeCreate',
  knowledge_update: 'interactions.mgmt.title.knowledgeUpdate',
  knowledge_delete: 'interactions.mgmt.title.knowledgeDelete',
  knowledge_import: 'interactions.mgmt.title.knowledgeImport',
  knowledge_document_update: 'interactions.mgmt.title.knowledgeDocUpdate',
  knowledge_document_delete: 'interactions.mgmt.title.knowledgeDocDelete',
  skill_create: 'interactions.mgmt.title.skillCreate',
  skill_update: 'interactions.mgmt.title.skillUpdate',
  skill_set_enabled: 'interactions.mgmt.title.skillSetEnabled',
  skill_delete: 'interactions.mgmt.title.skillDelete',
  cron_create: 'interactions.mgmt.title.cronCreate',
  cron_update: 'interactions.mgmt.title.cronUpdate',
  cron_delete: 'interactions.mgmt.title.cronDelete',
  plugin_deliver: 'interactions.mgmt.title.pluginDeliver',
  plugin_scaffold: 'interactions.mgmt.title.pluginScaffold'
}
const DESCRIPTION_KEYS: Record<ToolName, string> = {
  knowledge_create: 'interactions.mgmt.desc.knowledgeCreate',
  knowledge_update: 'interactions.mgmt.desc.knowledgeUpdate',
  knowledge_delete: 'interactions.mgmt.desc.knowledgeDelete',
  knowledge_import: 'interactions.mgmt.desc.knowledgeImport',
  knowledge_document_update: 'interactions.mgmt.desc.knowledgeDocUpdate',
  knowledge_document_delete: 'interactions.mgmt.desc.knowledgeDocDelete',
  skill_create: 'interactions.mgmt.desc.skillCreate',
  skill_update: 'interactions.mgmt.desc.skillUpdate',
  skill_set_enabled: 'interactions.mgmt.desc.skillSetEnabled',
  skill_delete: 'interactions.mgmt.desc.skillDelete',
  cron_create: 'interactions.mgmt.desc.cronCreate',
  cron_update: 'interactions.mgmt.desc.cronUpdate',
  cron_delete: 'interactions.mgmt.desc.cronDelete',
  plugin_deliver: 'interactions.mgmt.desc.pluginDeliver',
  plugin_scaffold: 'interactions.mgmt.desc.pluginScaffold'
}

function record(value: unknown): Data | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Data)
    : undefined
}
const text = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim())
const integer = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const revision = (value: unknown): value is number => integer(value) && value > 0
const hash = (value: unknown): value is string =>
  typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
const scope = (value: unknown): boolean => value === 'project' || value === 'global'
const stringFields = (data: Data, keys: string[]): boolean =>
  keys.every((key) => !Object.hasOwn(data, key) || typeof data[key] === 'string')

/** Only the complete, tool-matched server preview is a prepared operation.
 * Knowledge and skills intentionally publish a preview, not the internal envelope. */
function prepared(question: string, tool: ToolName): Data | undefined {
  const reason = question.trim().replace(/^安全策略拦截了此操作，是否允许执行？\r?\n原因：/, '')
  const match = new RegExp(
    `^${PROTOCOL_TITLES[tool]}确认\\r?\\n\\r?\\n([\\s\\S]+)\\r?\\n\\r?\\n确认后执行以上操作。$`
  ).exec(reason)
  if (!match) return undefined
  try {
    const value = record(JSON.parse(match[1]))
    if (!value) return undefined
    if (tool.startsWith('cron_')) return validCronPreview(value, tool)
    if (tool === 'plugin_deliver' || tool === 'plugin_scaffold') {
      return value.action === tool && text(value.id) ? value : undefined
    }
    if (value.action !== tool.replace(/^(knowledge|skill)_/, '')) return undefined
    return tool.startsWith('knowledge_')
      ? validKnowledgePreview(value, tool)
      : validSkillPreview(value, tool)
  } catch {
    return undefined
  }
}

function baseSnapshot(value: unknown): Data | undefined {
  const before = record(value)
  return before &&
    text(before.id) &&
    text(before.name) &&
    typeof before.description === 'string' &&
    revision(before.revision) &&
    integer(before.documentCount)
    ? before
    : undefined
}
function documentSnapshot(value: unknown): Data | undefined {
  const before = record(value)
  return before &&
    text(before.id) &&
    text(before.filename) &&
    text(before.contentType) &&
    revision(before.revision) &&
    (before.knowledgeBaseId === null || text(before.knowledgeBaseId))
    ? before
    : undefined
}
function validKnowledgeInput(input: Data, tool: ToolName, isPreview: boolean): boolean {
  if (!stringFields(input, ['name', 'description', 'filename', 'content', 'contentType', 'path']))
    return false
  if (
    Object.hasOwn(input, 'knowledgeBaseId') &&
    input.knowledgeBaseId !== null &&
    !text(input.knowledgeBaseId)
  )
    return false
  if (tool === 'knowledge_create') return text(input.name)
  if (tool === 'knowledge_update')
    return (
      (text(input.name) || typeof input.description === 'string') &&
      (!Object.hasOwn(input, 'name') || text(input.name))
    )
  if (tool === 'knowledge_import')
    return (
      text(input.knowledgeBaseId) &&
      (isPreview
        ? text(input.filename) &&
          text(input.content) &&
          text(input.contentType) &&
          !Object.hasOwn(input, 'path')
        : Object.hasOwn(input, 'path') !== Object.hasOwn(input, 'content') &&
          (text(input.path) || (text(input.content) && text(input.filename))))
    )
  if (tool === 'knowledge_document_update')
    return (
      ['filename', 'content', 'contentType', 'knowledgeBaseId'].some((key) =>
        Object.hasOwn(input, key)
      ) &&
      ['filename', 'content', 'contentType'].every(
        (key) => !Object.hasOwn(input, key) || text(input[key])
      )
    )
  return true
}
function validKnowledgePreview(value: Data, tool: ToolName): Data | undefined {
  const input = record(value.input)
  if (!text(value.id) || !input || !validKnowledgeInput(input, tool, true)) return undefined
  if (Object.hasOwn(input, 'content') && (!integer(input.bytes) || !hash(input.sha256)))
    return undefined
  if (value.warning !== undefined && typeof value.warning !== 'string') return undefined
  if (value.source !== undefined) {
    const source = record(value.source)
    if (
      tool !== 'knowledge_import' ||
      !source ||
      !text(source.path) ||
      !text(source.submittedPath) ||
      !hash(source.hash)
    )
      return undefined
  }
  if (tool === 'knowledge_create') return value.before === undefined ? value : undefined
  const before = tool.includes('document_')
    ? documentSnapshot(value.before)
    : baseSnapshot(value.before)
  if (!before || before.id !== (tool === 'knowledge_import' ? input.knowledgeBaseId : value.id))
    return undefined
  if (tool.endsWith('delete') && Object.keys(input).length) return undefined
  return value
}

function skillBefore(value: unknown): Data | undefined {
  const before = record(value)
  return before &&
    text(before.name) &&
    typeof before.description === 'string' &&
    typeof before.enabled === 'boolean' &&
    hash(before.hash) &&
    Array.isArray(before.files) &&
    before.files.every((file) => {
      const item = record(file)
      return item && text(item.path) && integer(item.size)
    })
    ? before
    : undefined
}
function validSkillPreview(value: Data, tool: ToolName): Data | undefined {
  if (
    !text(value.id) ||
    !/^skill-[a-f0-9]{32}$/.test(value.id) ||
    !scope(value.scope) ||
    !text(value.name) ||
    !text(value.directory)
  )
    return undefined
  if (tool === 'skill_create')
    return text(value.content) && value.before === undefined ? value : undefined
  const before = skillBefore(value.before)
  if (!before || before.name !== value.name) return undefined
  if (tool === 'skill_update' && !text(value.content)) return undefined
  if (tool === 'skill_set_enabled' && typeof value.enabled !== 'boolean') return undefined
  return value
}
function validArguments(args: Data | undefined, tool: ToolName): Data | undefined {
  if (!args) return undefined
  if (tool.startsWith('cron_')) {
    if (tool !== 'cron_create' && !text(args.id)) return undefined
    return tool === 'cron_delete' || validCronInput(args, tool === 'cron_create') ? args : undefined
  }
  if (tool.startsWith('knowledge_')) {
    if (!['knowledge_create', 'knowledge_import'].includes(tool) && !text(args.id)) return undefined
    return validKnowledgeInput(args, tool, false) ? args : undefined
  }
  if (args.scope !== undefined && !scope(args.scope)) return undefined
  if (tool === 'skill_create')
    return text(args.name) && text(args.description) && text(args.content) ? args : undefined
  if (!text(args.id) || !/^skill-[a-f0-9]{32}$/.test(args.id)) return undefined
  if (tool === 'skill_update')
    return text(args.content) && hash(args.expectedHash) ? args : undefined
  if (tool === 'skill_set_enabled') return typeof args.enabled === 'boolean' ? args : undefined
  return args
}

function validCronInput(input: Data, create: boolean): boolean {
  if (!stringFields(input, ['name', 'description', 'message', 'cronExpr', 'sessionId']))
    return false
  if (
    ['name', 'message', 'cronExpr', 'sessionId'].some(
      (key) => Object.hasOwn(input, key) && !text(input[key])
    )
  )
    return false
  if (input.configuration !== undefined && !isAutomationConfiguration(input.configuration))
    return false
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') return false
  if (input.agentId !== undefined && input.agentId !== null && !text(input.agentId)) return false
  if (
    input.timeoutSeconds !== undefined &&
    input.timeoutSeconds !== null &&
    !integer(input.timeoutSeconds)
  )
    return false
  if (
    input.thinkingMode !== undefined &&
    input.thinkingMode !== null &&
    typeof input.thinkingMode !== 'boolean' &&
    !isValidReasoningEffort(input.thinkingMode)
  )
    return false
  if (input.expectedRevision !== undefined && !revision(input.expectedRevision)) return false
  return create
    ? text(input.name) &&
        text(input.message) &&
        (isAutomationConfiguration(input.configuration) || text(input.cronExpr))
    : [
        'name',
        'description',
        'message',
        'cronExpr',
        'sessionId',
        'configuration',
        'enabled',
        'agentId',
        'thinkingMode',
        'timeoutSeconds'
      ].some((key) => Object.hasOwn(input, key))
}
function validCronPreview(value: Data, tool: ToolName): Data | undefined {
  if (tool === 'cron_create')
    return validCronInput(value, true) && isAutomationConfiguration(value.configuration)
      ? value
      : undefined
  const before = tool === 'cron_delete' ? value : record(value.before)
  if (!before || !isAutomationConfiguration(before.configuration)) return undefined
  try {
    validateAutomationJob(before)
  } catch {
    return undefined
  }
  if (tool === 'cron_delete') return value
  const changes = record(value.changes)
  return changes && validCronInput(changes, false) && changes.expectedRevision === before.revision
    ? value
    : undefined
}

function display(value: unknown): string {
  return value === null ? t('interactions.mgmt.unassignedKnowledgeBase') : value === '' ? t('interactions.common.empty') : String(value)
}
function field(
  presentation: PermissionPresentation,
  label: string,
  value: unknown,
  previous?: unknown
): void {
  if (value === undefined) return
  const item: PermissionField = {
    label,
    value: display(value),
    ...(previous === undefined ? {} : { previous: display(previous) })
  }
  if (
    item.value.length > 180 ||
    /[\r\n]/.test(item.value) ||
    (item.previous?.length ?? 0) > 180 ||
    /[\r\n]/.test(item.previous ?? '')
  ) {
    presentation.sections.push({
      id: `management-${presentation.sections.length}`,
      label,
      text: item.value,
      ...(item.previous === undefined ? {} : { previous: item.previous })
    })
  } else presentation.fields.push(item)
}
function section(
  presentation: PermissionPresentation,
  label: string,
  values: Omit<PermissionSection, 'id' | 'label'>
): void {
  presentation.sections.push({ id: `management-${presentation.sections.length}`, label, ...values })
}

function knowledge(
  presentation: PermissionPresentation,
  tool: ToolName,
  preview: Data | undefined,
  args: Data | undefined
): void {
  const input = preview ? record(preview.input)! : args
  if (!input) return
  const before = record(preview?.before)
  const document = tool === 'knowledge_import' || tool.includes('document_')
  presentation.summary =
    tool === 'knowledge_create'
      ? String(input.name)
      : tool === 'knowledge_import'
        ? text(input.filename)
          ? input.filename
          : undefined
        : before
          ? String(document ? before.filename : before.name)
          : undefined
  field(
    presentation,
    document ? t('interactions.mgmt.field.documentId') : t('interactions.mgmt.field.knowledgeBaseId'),
    preview?.id ?? (tool === 'knowledge_import' ? undefined : input.id)
  )
  if (tool === 'knowledge_create') field(presentation, t('interactions.field.description'), input.description)
  if (tool === 'knowledge_update') {
    field(presentation, t('interactions.field.name'), input.name, before?.name)
    field(presentation, t('interactions.field.description'), input.description, before?.description)
  }
  if (tool === 'knowledge_delete') {
    field(presentation, t('interactions.field.description'), before?.description)
    field(presentation, t('interactions.mgmt.field.documentCount'), before?.documentCount)
  }
  if (document) {
    const updating = tool === 'knowledge_document_update'
    field(presentation, t('interactions.mgmt.field.filename'), input.filename, updating ? before?.filename : undefined)
    const baseId =
      input.knowledgeBaseId !== undefined ? input.knowledgeBaseId : before?.knowledgeBaseId
    field(
      presentation,
      t('interactions.mgmt.field.knowledgeBase'),
      tool === 'knowledge_import' && before
        ? t('interactions.mgmt.knowledgeBaseWithId', { name: String(before.name), id: String(baseId) })
        : baseId,
      updating && Object.hasOwn(input, 'knowledgeBaseId') ? before?.knowledgeBaseId : undefined
    )
    field(
      presentation,
      t('interactions.mgmt.field.contentType'),
      input.contentType ?? before?.contentType,
      updating && Object.hasOwn(input, 'contentType') ? before?.contentType : undefined
    )
  }
  if (typeof input.content === 'string') {
    const facts: PermissionField[] = []
    if (integer(input.bytes)) facts.push({ label: t('interactions.mgmt.field.contentSize'), value: t('interactions.common.bytes', { count: input.bytes }) })
    if (hash(input.sha256)) facts.push({ label: 'SHA-256', value: input.sha256 })
    // The document preview deliberately omits old content; never invent a diff.
    section(presentation, tool === 'knowledge_document_update' ? t('interactions.mgmt.section.updatedContent') : t('interactions.mgmt.section.documentContent'), {
      text: input.content,
      ...(facts.length ? { facts } : {})
    })
  }
  const source = record(preview?.source)
  if (source)
    section(presentation, t('interactions.mgmt.field.sourceFile'), {
      facts: [
        { label: t('interactions.tool.field.filePath'), value: String(source.path) },
        ...(source.path === source.submittedPath
          ? []
          : [{ label: t('interactions.mgmt.field.submittedPath'), value: String(source.submittedPath) }]),
        { label: t('interactions.mgmt.field.fileHash'), value: String(source.hash) }
      ]
    })
  else if (text(input.path)) field(presentation, t('interactions.mgmt.field.sourceFile'), input.path)
  if (text(preview?.warning)) section(presentation, t('interactions.mgmt.section.importNotice'), { text: preview.warning })
}

function skill(
  presentation: PermissionPresentation,
  tool: ToolName,
  preview: Data | undefined,
  args: Data | undefined
): void {
  const input = preview ?? args
  if (!input) return
  const before = record(preview?.before)
  if (text(input.name)) presentation.summary = input.name
  field(presentation, t('interactions.mgmt.field.skillId'), input.id)
  if (scope(input.scope))
    field(
      presentation,
      t('interactions.field.scope'),
      input.scope === 'global' ? t('interactions.common.scopeGlobal') : t('interactions.common.scopeProject')
    )
  field(presentation, t('interactions.mgmt.field.skillDir'), preview?.directory)
  if (tool === 'skill_create') {
    const description =
      preview && typeof input.content === 'string'
        ? input.content.match(/^---\r?\nname: [^\r\n]+\r?\ndescription: ([^\r\n]+)\r?\n---/)?.[1]
        : input.description
    field(presentation, t('interactions.field.description'), description)
  }
  if (tool === 'skill_set_enabled') {
    presentation.title = presentation.confirmLabel = input.enabled
      ? t('interactions.mgmt.title.skillEnable')
      : t('interactions.mgmt.title.skillDisable')
    field(
      presentation,
      t('interactions.mgmt.field.enabledStatus'),
      input.enabled ? t('interactions.common.enabled') : t('interactions.common.disabled'),
      before ? (before.enabled ? t('interactions.common.enabled') : t('interactions.common.disabled')) : undefined
    )
  }
  if (tool === 'skill_delete' || tool === 'skill_set_enabled')
    field(presentation, t('interactions.field.description'), before?.description)
  if (typeof input.content === 'string')
    section(presentation, tool === 'skill_update' ? t('interactions.mgmt.section.updatedContent') : t('interactions.mgmt.section.skillContent'), {
      text: input.content
    })
  if (before && Array.isArray(before.files) && before.files.length)
    section(presentation, tool === 'skill_delete' ? t('interactions.mgmt.section.filesToDelete') : t('interactions.mgmt.section.existingFiles'), {
      items: before.files.map((file) => {
        const entry = record(file)!
        return t('interactions.mgmt.fileWithSize', { path: String(entry.path), size: String(entry.size) })
      })
    })
}

const CRON_SETTING_LABEL_KEYS = {
  scheduleRule: 'interactions.mgmt.field.scheduleRule',
  intervalAnchor: 'interactions.mgmt.field.intervalAnchor',
  targetLocation: 'interactions.mgmt.field.targetLocation',
  notification: 'interactions.mgmt.field.notification',
  toolProfile: 'interactions.mgmt.field.toolProfile'
} as const
type CronSettingKey = keyof typeof CRON_SETTING_LABEL_KEYS

function cronSettings(value: unknown): Partial<Record<CronSettingKey, string>> {
  if (!isAutomationConfiguration(value)) return {}
  const target = value.target
  return {
    scheduleRule: scheduleLabel({ configuration: value, cronExpr: null }),
    ...(value.schedule.kind === 'interval'
      ? { intervalAnchor: new Date(value.schedule.anchorAt).toISOString() }
      : {}),
    targetLocation:
      target.kind === 'session'
        ? t('interactions.mgmt.cronTarget.session', { sessionId: target.sessionId })
        : target.kind === 'workspace'
          ? ('workspacePath' in target
              ? t('interactions.mgmt.cronTarget.workspacePath', { path: target.workspacePath })
              : t('interactions.mgmt.cronTarget.workspaceSession', { sessionId: target.sourceSessionId }))
          : t('interactions.mgmt.cronTarget.isolated'),
    notification:
      value.notificationPolicy === 'silent'
        ? t('interactions.mgmt.cronNotify.silent')
        : value.notificationPolicy === 'on_alert'
          ? t('interactions.mgmt.cronNotify.onAlert')
          : t('interactions.mgmt.cronNotify.everyRun'),
    ...(value.toolProfile === 'code' ? { toolProfile: t('interactions.mgmt.cronToolProfile.legacyCode') } : {})
  }
}
function thinkingLabel(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (value === null) return t('interactions.mgmt.thinking.default')
  if (typeof value === 'boolean') return value ? t('interactions.mgmt.thinking.on') : t('interactions.mgmt.thinking.off')
  const effortKeys: Record<string, string> = {
    low: 'interactions.mgmt.thinking.low',
    medium: 'interactions.mgmt.thinking.medium',
    high: 'interactions.mgmt.thinking.high'
  }
  const key = effortKeys[String(value)]
  return key ? t(key) : undefined
}
function timeoutLabel(value: unknown): string | undefined {
  return value === undefined
    ? undefined
    : value === null || value === 0
      ? t('interactions.common.unlimited')
      : t('interactions.common.seconds', { value: String(value) })
}
function cron(
  presentation: PermissionPresentation,
  tool: ToolName,
  preview: Data | undefined,
  args: Data | undefined
): void {
  const before = preview && (tool === 'cron_delete' ? preview : record(preview.before))
  const input = preview ? (tool === 'cron_update' ? record(preview.changes) : preview) : args
  if (!input) return
  const updating = tool === 'cron_update'
  const previous = updating ? before : undefined
  presentation.summary =
    before && text(before.name) ? before.name : text(input.name) ? input.name : undefined
  field(presentation, t('interactions.mgmt.field.taskId'), before?.id ?? (tool === 'cron_create' ? undefined : input.id))
  if (updating) field(presentation, t('interactions.field.name'), input.name, previous?.name)
  field(presentation, t('interactions.field.description'), input.description, previous?.description)
  if (text(input.message))
    section(presentation, t('interactions.mgmt.section.taskPrompt'), {
      text: input.message,
      ...(previous && typeof previous.message === 'string' ? { previous: previous.message } : {})
    })
  const settings = cronSettings(input.configuration)
  const priorSettings = cronSettings(previous?.configuration)
  for (const [settingKey, value] of Object.entries(settings) as Array<[CronSettingKey, string]>)
    field(presentation, t(CRON_SETTING_LABEL_KEYS[settingKey]), value, priorSettings[settingKey])
  if (!isAutomationConfiguration(input.configuration)) {
    field(presentation, t('interactions.mgmt.field.cronExpr'), input.cronExpr, previous?.cronExpr ?? undefined)
    field(presentation, t('interactions.mgmt.field.targetSession'), input.sessionId, previous?.sessionId ?? undefined)
  }
  const enabled = input.enabled ?? (tool === 'cron_create' ? true : undefined)
  field(
    presentation,
    t('interactions.mgmt.field.scheduleStatus'),
    typeof enabled === 'boolean' ? (enabled ? t('interactions.common.enabled') : t('interactions.mgmt.cronStatus.paused')) : undefined,
    previous ? (previous.enabled ? t('interactions.common.enabled') : t('interactions.mgmt.cronStatus.paused')) : undefined
  )
  if (tool === 'cron_create' && enabled === false)
    presentation.reason = t('interactions.mgmt.cronCreatePausedReason')
  if (
    updating &&
    typeof input.enabled === 'boolean' &&
    Object.keys(input).every((key) => ['id', 'enabled', 'expectedRevision'].includes(key))
  ) {
    presentation.title = presentation.confirmLabel = input.enabled
      ? t('interactions.mgmt.title.cronEnable')
      : t('interactions.mgmt.title.cronPause')
    presentation.reason = input.enabled
      ? t('interactions.mgmt.cronEnableReason')
      : t('interactions.mgmt.cronPauseReason')
  }
  field(
    presentation,
    'Agent',
    input.agentId === null ? t('interactions.mgmt.cronClearAgent') : input.agentId,
    previous && Object.hasOwn(input, 'agentId') ? (previous.agentId ?? t('interactions.mgmt.cronNoAgent')) : undefined
  )
  field(
    presentation,
    t('interactions.mgmt.field.thinkingMode'),
    thinkingLabel(input.thinkingMode),
    previous ? thinkingLabel(previous.thinkingMode) : undefined
  )
  field(
    presentation,
    t('interactions.mgmt.field.timeoutSeconds'),
    timeoutLabel(input.timeoutSeconds),
    previous ? timeoutLabel(previous.timeoutSeconds) : undefined
  )
}

function pluginDeliver(
  presentation: PermissionPresentation,
  preview: Data | undefined,
  args: Data | undefined
): void {
  const source = preview ?? args ?? {}
  if (preview?.isUpgrade === true) {
    presentation.title = presentation.confirmLabel = t('interactions.mgmt.title.pluginUpgradeDeliver')
  }
  const sep = t('interactions.common.listSeparator')
  field(presentation, t('interactions.mgmt.field.pluginName'), text(source.name) ? `${source.name} (${String(source.id ?? '')})` : source.id)
  field(presentation, t('interactions.mgmt.field.pluginVersion'), source.version)
  field(
    presentation,
    t('interactions.mgmt.field.deliveryMode'),
    source.mode === 'draft' ? t('interactions.mgmt.deliveryMode.draft') : t('interactions.mgmt.deliveryMode.publish')
  )
  if (Array.isArray(source.tools) && source.tools.length) {
    field(presentation, t('interactions.mgmt.field.includedTools'), source.tools.map(String).join(sep))
  }
  if (Array.isArray(source.pages) && source.pages.length) {
    field(presentation, t('interactions.mgmt.field.uiPages'), source.pages.map(p => record(p)?.title ?? record(p)?.id ?? '').filter(Boolean).join(sep))
  }
  if (Array.isArray(source.requestedPermissions) && source.requestedPermissions.length) {
    field(presentation, t('interactions.mgmt.field.requestedPermissions'), source.requestedPermissions.map(String).join(sep))
  }
  if (Array.isArray(source.tests) && source.tests.length) {
    field(presentation, t('interactions.mgmt.field.autoVerification'), t('interactions.mgmt.testCaseCount', { count: source.tests.length }))
  }
}

function finishDetails(presentation: PermissionPresentation, tool: ToolName): void {
  // Keep the overview small; identifiers and exact changes belong in the inspector.
  const descriptionLabel = t('interactions.field.description')
  const facts = presentation.fields.filter(
    (item) => item.label !== descriptionLabel || item.previous !== undefined
  )
  presentation.fields = presentation.fields.filter((item) => !facts.includes(item))
  const label = tool.startsWith('plugin_')
    ? t('interactions.mgmt.section.pluginDelivery')
    : tool.startsWith('cron_')
      ? t('interactions.mgmt.section.cronSettings')
      : tool.startsWith('skill_')
        ? t('interactions.mgmt.section.skillDetails')
        : tool === 'knowledge_import' || tool.includes('document_')
          ? t('interactions.mgmt.section.documentDetails')
          : t('interactions.mgmt.section.knowledgeBaseDetails')
  presentation.sections.push({
    id: 'management-operation',
    label,
    text: presentation.reason,
    ...(facts.length ? { facts } : {})
  })
  presentation.reason = undefined
}

/** Presentation never changes approval values or the prepared operation kept by the engine. */
export function appendManagementPresentation(
  presentation: PermissionPresentation,
  pending: PendingInteraction
): boolean {
  if (!Object.hasOwn(PROTOCOL_TITLES, pending.toolName)) return false
  const tool = pending.toolName as ToolName
  presentation.kind = 'management'
  presentation.title = presentation.confirmLabel = t(TITLE_KEYS[tool])
  presentation.destructive = tool.endsWith('_delete')
  presentation.reason = t(DESCRIPTION_KEYS[tool])
  const preview = prepared(pending.question, tool)
  const args = tool.startsWith('plugin_') ? record(pending.args) : validArguments(record(pending.args), tool)
  if (tool.startsWith('plugin_')) pluginDeliver(presentation, preview, args)
  else if (tool.startsWith('knowledge_')) knowledge(presentation, tool, preview, args)
  else if (tool.startsWith('skill_')) skill(presentation, tool, preview, args)
  else cron(presentation, tool, preview, args)
  if (!preview && !args) presentation.reason = t('interactions.mgmt.expandFullArgsHint', { reason: presentation.reason })
  finishDetails(presentation, tool)
  return true
}
