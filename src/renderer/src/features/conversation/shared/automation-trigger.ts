import { t } from '@renderer/core/i18n'

export interface AutomationTrigger {
  kind: 'scheduled' | 'manual'
  jobId: string
  runId: string
  jobName?: string
}

/** Validate read-only automation trigger metadata attached by the engine. */
export function normalizeAutomationTrigger(value: unknown): AutomationTrigger | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const kind = record.kind === 'scheduled' || record.kind === 'manual' ? record.kind : null
  const jobId = typeof record.jobId === 'string' && record.jobId.trim() ? record.jobId.trim() : null
  const runId = typeof record.runId === 'string' && record.runId.trim() ? record.runId.trim() : null
  if (!kind || !jobId || !runId) return undefined
  const jobName = typeof record.jobName === 'string' && record.jobName.trim() ? record.jobName.trim() : undefined
  return { kind, jobId, runId, ...(jobName ? { jobName } : {}) }
}

export function automationTriggerLabel(trigger: AutomationTrigger): string {
  const prefix = trigger.kind === 'manual' ? t('conversation.s1.automation.manualRun') : t('conversation.s1.automation.scheduledTask')
  return trigger.jobName ? `${prefix} · ${trigger.jobName}` : prefix
}

/**
 * Strip internal scheduling/protocol wrappers from user-visible automation text
 * without touching ordinary user messages that happen to mention markdown or HTML.
 */
export function stripInternalAutomationWrappers(content: string): string {
  if (!content) return content
  let text = content.replace(/<!--aether-[a-z0-9_:-]+-->[\s\S]*?<!--\/aether-[a-z0-9_:-]+-->/gi, '').trim()

  // Unwrap <heartbeat>...</heartbeat> envelope when structured tags are present.
  const trimmed = text.trim()
  if (trimmed.startsWith('<heartbeat>') && trimmed.endsWith('</heartbeat>')) {
    const inner = trimmed.slice('<heartbeat>'.length, -'</heartbeat>'.length)
    const match = /<instructions>([\s\S]*?)<\/instructions>/.exec(inner)
    if (match) return match[1].replace(/^\r?\n/, '').replace(/\r?\n$/, '').trim()
  }

  // Strip structured four-line automation header emitted by legacy/external runners.
  const lines = text.split('\n')
  if (
    lines.length >= 5 &&
    lines[0].startsWith('Automation: ') &&
    lines[1].startsWith('Automation ID: ') &&
    lines[2].startsWith('Automation memory: ') &&
    lines[3].startsWith('Last run: ') &&
    lines[4].trim() === ''
  ) {
    const body = lines.slice(5).join('\n').trim()
    if (body) return body
  }

  return text
}
