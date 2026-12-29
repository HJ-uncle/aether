import { t } from '@renderer/core/i18n'
import type { PendingInteraction } from '../../core/engine/pending'
import type { GuardianDecisionMeta, GuardianFallbackCode, GuardianRiskLevel } from '../../core/engine/security'
import { toolDisplayName } from '../../core/engine/tool-labels'
import { pluginPermissionPresentation } from '../plugins/plugin-permission-presentation'
import { appendManagementPresentation } from './management-permission-presentation'
import { appendMcpPresentation } from './mcp-permission-presentation'
import { appendToolPresentation } from './tool-permission-presentation'
import { permissionValueTree } from './permission-value-tree'

export interface PermissionField {
  label: string
  value: string
  previous?: string
}

export interface PermissionValueNode {
  label: string
  kind: 'string' | 'number' | 'boolean' | 'null' | 'undefined' | 'array' | 'object'
  value?: string
  children?: PermissionValueNode[]
}

export interface PermissionSection {
  id: string
  label: string
  text?: string
  items?: string[]
  entries?: Array<{ id: string; label: string }>
  previous?: string
  previousEntries?: Array<{ id: string; label: string }>
  pluginTools?: Array<{ name: string; description: string; entry: string; inputSchema: string }>
  files?: Array<{ path: string; content: string }>
  facts?: PermissionField[]
  tree?: PermissionValueNode[]
  code?: boolean
}

export interface GuardianNoticePresentation {
  tone: 'warn' | 'danger' | 'neutral'
  headline: string
  riskLabel: string
  reason?: string
  durationText?: string
  isFallback: boolean
}

export interface PermissionPresentation {
  kind?: 'plugin' | 'management' | 'tool'
  title: string
  summary?: string
  confirmLabel: string
  destructive: boolean
  fields: PermissionField[]
  sections: PermissionSection[]
  reason?: string
  /** Requested justification for a one-shot command outside the OS sandbox. */
  sandboxEscalation?: string
  guardianNotice?: GuardianNoticePresentation
  raw: string
}

const GUARDIAN_RISK_LABEL_KEYS: Record<GuardianRiskLevel, string> = {
  low: 'interactions.guardian.riskLow',
  medium: 'interactions.guardian.riskMedium',
  high: 'interactions.guardian.riskHigh',
  unknown: 'interactions.guardian.riskUnknown'
}

const GUARDIAN_FALLBACK_LABEL_KEYS: Record<GuardianFallbackCode, string> = {
  timeout: 'interactions.guardian.fallback.timeout',
  no_model: 'interactions.guardian.fallback.noModel',
  invalid_output: 'interactions.guardian.fallback.invalidOutput',
  provider_error: 'interactions.guardian.fallback.providerError',
  risk_threshold_exceeded: 'interactions.guardian.fallback.riskThresholdExceeded'
}

function formatGuardianDuration(durationMs?: number): string | undefined {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return undefined
  return durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)}s` : `${Math.round(durationMs)}ms`
}

export function describeGuardianReview(review?: GuardianDecisionMeta): GuardianNoticePresentation | undefined {
  if (!review) return undefined
  const riskLabel = t(GUARDIAN_RISK_LABEL_KEYS[review.riskLevel] ?? GUARDIAN_RISK_LABEL_KEYS.unknown)
  const trimmedReason = review.reason.trim()
  const durationText = formatGuardianDuration(review.durationMs)
  if (review.fallback) {
    const fallbackLabel = review.fallbackCode ? t(GUARDIAN_FALLBACK_LABEL_KEYS[review.fallbackCode]) : undefined
    return {
      tone: 'neutral',
      headline: t('interactions.guardian.fallbackHeadline'),
      riskLabel,
      reason: trimmedReason || fallbackLabel,
      ...(durationText ? { durationText } : {}),
      isFallback: true
    }
  }
  return {
    tone: review.riskLevel === 'high' ? 'danger' : 'warn',
    headline: t('interactions.guardian.escalatedHeadline', { risk: riskLabel }),
    riskLabel,
    reason: trimmedReason || undefined,
    ...(durationText ? { durationText } : {}),
    isFallback: false
  }
}

type AgentAction = 'create' | 'update' | 'delete'
interface AgentPreview {
  config: Record<string, unknown>
  id?: string
  before?: Record<string, unknown>
}

// Engine preview envelopes use fixed Chinese action words for protocol matching.
const PROTOCOL_AGENT_ACTIONS: Record<AgentAction, string> = {
  create: '创建',
  update: '更新',
  delete: '删除'
}
const AGENT_ACTION_TITLE_KEYS: Record<AgentAction, string> = {
  create: 'interactions.permission.agentAction.create',
  update: 'interactions.permission.agentAction.update',
  delete: 'interactions.permission.agentAction.delete'
}
const AGENT_LABEL_KEYS: Record<string, string> = {
  name: 'interactions.field.name',
  description: 'interactions.field.description',
  model: 'interactions.field.model',
  temperature: 'interactions.field.temperature',
  systemPrompt: 'interactions.permission.agentField.systemPrompt',
  allowedTools: 'interactions.permission.agentField.allowedTools',
  skills: 'interactions.permission.agentField.skills',
  mcpServers: 'interactions.permission.agentField.mcpServers',
  knowledgeBases: 'interactions.permission.agentField.knowledgeBases'
}
const listKeys = ['allowedTools', 'skills', 'mcpServers', 'knowledgeBases']

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim())
}

function validConfig(config: Record<string, unknown>): boolean {
  return Object.entries(config).every(([key, value]) => {
    if (['name', 'description', 'model', 'systemPrompt'].includes(key))
      return typeof value === 'string' && (key !== 'name' || Boolean(value.trim()))
    if (key === 'temperature')
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 2
    if (listKeys.includes(key))
      return Array.isArray(value) && value.every((item) => typeof item === 'string')
    return true
  })
}

function permissionReason(question: string): string {
  return question.trim().replace(/^安全策略拦截了此操作，是否允许执行？\r?\n原因：/, '')
}

function repeatsArguments(reason: string, args: Record<string, unknown> | undefined): boolean {
  if (!args) return false
  try { return JSON.stringify(JSON.parse(reason)) === JSON.stringify(args) }
  catch { return false }
}

/** Only the engine's complete, action-matched preview envelope is authoritative.
 * Arbitrary JSON in a tool's explanation must never become an Agent mutation. */
function preparedAgentPreview(question: string, action: AgentAction): AgentPreview | undefined {
  const text = permissionReason(question)
  const match = new RegExp(
    `^Agent ${PROTOCOL_AGENT_ACTIONS[action]}确认\\r?\\n\\r?\\n([\\s\\S]+)\\r?\\n\\r?\\n确认后执行以上配置。$`
  ).exec(text)
  if (!match) return undefined
  let data: Record<string, unknown> | undefined
  try {
    data = record(JSON.parse(match[1]))
  } catch {
    return undefined
  }
  if (!data) return undefined
  if (action === 'create')
    return nonempty(data.name) && validConfig(data) ? { config: data } : undefined
  if (!nonempty(data.id)) return undefined
  const before = record(action === 'delete' ? data.agent : data.before)
  if (!before || before.id !== data.id || !nonempty(before.name) || !validConfig(before))
    return undefined
  if (action === 'delete') return { config: before, id: data.id }
  const changes = record(data.changes)
  const after = record(data.after)
  if (!changes || !Object.keys(changes).length || !after || !validConfig(changes)) return undefined
  const expected = { ...before, ...changes }
  if (
    Object.keys(expected).length !== Object.keys(after).length ||
    !Object.keys(expected).every(
      (key) =>
        Object.hasOwn(after, key) && JSON.stringify(expected[key]) === JSON.stringify(after[key])
    )
  )
    return undefined
  return { config: changes, id: data.id, before }
}

function valueText(value: unknown): string {
  if (typeof value === 'string') return value || t('interactions.common.empty')
  if (value === null) return 'null'
  return JSON.stringify(value, null, 2) ?? t('interactions.common.notProvided')
}

function permissionItems(key: string, values: string[]): string[] {
  return key === 'allowedTools'
    ? values.map((id) => {
        const name = toolDisplayName(id)
        return name === id ? id : t('interactions.permission.toolNameWithId', { name, id })
      })
    : values
}

function configValue(key: string, value: unknown): string {
  if (key === 'model' && value === '') return t('interactions.permission.useTaskModel')
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    if (!value.length) return key === 'allowedTools' ? t('interactions.permission.chatOnly') : t('interactions.common.none')
    return permissionItems(key, value).join('\n')
  }
  return valueText(value)
}

function appendAgentConfig(
  presentation: PermissionPresentation,
  config: Record<string, unknown>,
  before?: Record<string, unknown>
): void {
  const extra: Record<string, unknown> = Object.create(null)
  for (const [key, value] of Object.entries(config)) {
    if (key === 'name' && !before && value === presentation.summary) continue
    const label = Object.hasOwn(AGENT_LABEL_KEYS, key) ? t(AGENT_LABEL_KEYS[key]) : undefined
    if (!label) {
      // Identity is shown separately; storage metadata stays in the full preview.
      if (!['id', 'tenantId', 'createdAt', 'updatedAt'].includes(key)) extra[key] = value
      continue
    }
    const previous = before
      ? { previous: Object.hasOwn(before, key) ? configValue(key, before[key]) : t('interactions.common.notProvided') }
      : {}
    if (
      listKeys.includes(key) &&
      Array.isArray(value) &&
      value.every((item) => typeof item === 'string')
    ) {
      if (!value.length && key === 'allowedTools' && !before) {
        presentation.fields.push({ label, value: t('interactions.permission.chatOnly'), ...previous })
        continue
      }
      if (!value.length && !before) continue
      const previousTools = before?.allowedTools
      presentation.sections.push({
        id: key,
        label,
        ...(value.length
          ? { items: permissionItems(key, value) }
          : { text: configValue(key, value) }),
        ...previous,
        ...(key === 'allowedTools'
          ? {
              entries: value.map((id) => ({ id, label: toolDisplayName(id) })),
              ...(Array.isArray(previousTools) &&
              previousTools.every((id) => typeof id === 'string')
                ? {
                    previousEntries: previousTools.map((id) => ({ id, label: toolDisplayName(id) }))
                  }
                : {})
            }
          : {})
      })
    } else if (
      key === 'systemPrompt' ||
      (typeof value === 'string' && (value.length > 180 || /[\r\n]/.test(value))) ||
      (value !== null && typeof value === 'object')
    ) {
      presentation.sections.push({ id: key, label, text: valueText(value), ...previous })
    } else {
      presentation.fields.push({ label, value: configValue(key, value), ...previous })
    }
  }
  if (Object.keys(extra).length)
    presentation.sections.push({
      id: 'additional-config',
      label: t('interactions.permission.section.otherConfig'),
      tree: permissionValueTree(extra)
    })
}

/** Presentation only: approval identity, parameter payload and response values are untouched. */
export function permissionPresentation(pending: PendingInteraction): PermissionPresentation {
  const args = record(pending.args)
  const guardianNotice = describeGuardianReview(pending.guardianReview)
  const presentation: PermissionPresentation = {
    title: toolDisplayName(pending.toolName),
    confirmLabel: guardianNotice
      ? (guardianNotice.isFallback ? t('interactions.permission.allowThisTime') : t('interactions.permission.allowAnyway'))
      : t('interactions.permission.allowAction'),
    destructive: false,
    fields: [],
    sections: [],
    ...(guardianNotice ? { guardianNotice } : {}),
    raw: args
      ? `${pending.question}\n\n${t('interactions.permission.rawArgsHeading')}\n${JSON.stringify(args, null, 2)}`
      : pending.question
  }
  const plugin = pluginPermissionPresentation(pending, presentation)
  if (plugin) return plugin
  if (pending.memoryChange) {
    const mc = pending.memoryChange
    const memoryTypeKeys: Record<string, string> = {
      fact: 'interactions.permission.memoryType.fact',
      preference: 'interactions.permission.memoryType.preference',
      decision: 'interactions.permission.memoryType.decision',
      lesson: 'interactions.permission.memoryType.lesson',
      narrative: 'interactions.permission.memoryType.narrative',
      milestone: 'interactions.permission.memoryType.milestone'
    }
    presentation.kind = 'tool'
    presentation.title =
      mc.action === 'forget'
        ? t('interactions.permission.memoryTitle.forget')
        : mc.action === 'update'
          ? t('interactions.permission.memoryTitle.update')
          : t('interactions.permission.memoryTitle.write')
    presentation.destructive = mc.action === 'forget'
    presentation.confirmLabel =
      mc.action === 'forget'
        ? t('interactions.common.confirmDelete')
        : t('interactions.permission.confirmSave')
    const multipleCandidates = mc.action === 'forget' && mc.options.filter(o => o.action === 'forget').length > 1
    if (multipleCandidates) {
      presentation.summary = t('interactions.permission.memoryMultipleCandidates')
    } else if (mc.action === 'update' && mc.previousSummary) {
      presentation.fields.push({ label: t('interactions.permission.memoryContent'), value: mc.summary, previous: mc.previousSummary })
    } else {
      presentation.fields.push({ label: t('interactions.permission.memoryContent'), value: mc.summary })
    }
    if (mc.memoryType && Object.hasOwn(memoryTypeKeys, mc.memoryType)) {
      presentation.fields.push({ label: t('interactions.permission.memoryTypeLabel'), value: t(memoryTypeKeys[mc.memoryType]) })
    }
    presentation.reason = t('interactions.permission.memoryReason')
    return presentation
  }
  const action = /^agent_(?:do_)?(create|update|delete)$/.exec(pending.toolName)?.[1] as
    AgentAction | undefined
  if (action) {
    const preview = preparedAgentPreview(pending.question, action)
    const config = preview?.config ?? args ?? {}
    const target = action === 'update' ? preview?.before?.name : config.name
    presentation.title = t(AGENT_ACTION_TITLE_KEYS[action])
    presentation.confirmLabel = t(AGENT_ACTION_TITLE_KEYS[action])
    presentation.destructive = action === 'delete'
    if (nonempty(target)) presentation.summary = target
    const id = preview?.id ?? (nonempty(config.id) ? config.id : undefined)
    if (id) presentation.fields.push({ label: 'Agent ID', value: id })
    appendAgentConfig(presentation, config, preview?.before)
    return presentation
  }

  if (appendManagementPresentation(presentation, pending)) return presentation
  if (appendMcpPresentation(presentation, pending)) return presentation

  appendToolPresentation(presentation, pending)
  const reason = permissionReason(pending.question)
  if (repeatsArguments(reason, args)) return presentation
  if (reason.length > 280 || /\r?\n\s*\r?\n/.test(reason))
    presentation.sections.push({ id: 'description', label: t('interactions.permission.section.requestReason'), text: reason })
  else if (reason) presentation.reason = reason
  return presentation
}
