import type { ChatMessage } from '@renderer/core/engine/useChat'
import { t } from '@renderer/core/i18n'
import { exportCommandJob } from '@renderer/core/engine/command-job-state'
import { exportSubagentDetails, toolStatusLabel } from '@renderer/core/engine/subagent-state'
import { exportToolDiagnostics } from '@renderer/core/engine/tool-feedback'
import { toolDisplayName, toolParamSummary } from './tool-names'
import { mentionToken, userMessageDraft } from './mention-context'
import { pairEscalationRetryIds } from '../sandbox-escalation-chain'

export interface MessageExportDocumentOptions {
  /** The conversation title shown as the document heading. */
  title: string
  /** The task workspace, or null for a standalone conversation. */
  workspace?: string | null
  /** Number of complete conversation turns included in the document. */
  turnCount: number
  /** Injectable for deterministic tests; callers normally omit it. */
  exportedAt?: Date
}

function exportDate(value: Date): string {
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ${pad(value.getHours())}:${pad(value.getMinutes())}`
}

function singleLine(value: string, fallback: string): string {
  const normalized = value.replace(/[\r\n]+/g, ' ').trim()
  return normalized || fallback
}

/**
 * Add the small amount of context needed when a selected Work conversation is
 * copied or downloaded. Keeping this separate from message serialization
 * preserves the existing format for individual message actions.
 */
export function buildMessageExportDocument(body: string, options: MessageExportDocumentOptions): string {
  if (!body.trim()) return ''
  const title = singleLine(options.title, t('conversation.s2.export.untitledSession'))
  const workspace = singleLine(options.workspace ?? '', t('conversation.s2.export.standaloneTask'))
  const turnCount = Math.max(0, Math.floor(options.turnCount))
  const lines = [
    `# ${title}`,
    '',
    t('conversation.s2.export.metaWorkspace', { workspace }),
    t('conversation.s2.export.metaExportedAt', { time: exportDate(options.exportedAt ?? new Date()) }),
    t('conversation.s2.export.metaTurnCount', { count: turnCount }),
    '',
    '---',
    '',
    body
  ]
  return lines.join('\n')
}

import { automationTriggerLabel, stripInternalAutomationWrappers } from './automation-trigger'

function exportedUserText(content: string): string {
  const draft = userMessageDraft(content)
  let text = '', cursor = 0
  for (const mention of draft.mentions) {
    if (!mention.attachmentId || mention.textOffset === undefined) continue
    const start = mention.textOffset
    text += draft.text.slice(cursor, start) + mention.displayText
    cursor = start + mentionToken(mention).length
  }
  return (text + draft.text.slice(cursor)).trimEnd()
}

function formatExportedToolLine(
  tool: ChatMessage['tools'][number],
  includeDeliveryReceipts: boolean,
  linkedBlocked?: ChatMessage['tools'][number]
): string {
  const state = toolStatusLabel(tool)
  const summary = tool.args ? toolParamSummary(tool.args, tool.name) : ''
  const details = tool.commandJob
    ? exportCommandJob(tool.commandJob)
    : tool.name === 'subagent' || tool.name === 'subagent_start' || (tool.name === 'subagent_followup' && Boolean(tool.subagent))
      ? exportSubagentDetails(tool)
      : exportToolDiagnostics(tool, { includeDeliveryReceipts })
  const linkNote = linkedBlocked
    ? t('core.commandJob.exportLinkedRetry', { blockedJobId: linkedBlocked.commandJob?.jobId ?? linkedBlocked.id })
    : ''
  const fullDetails = [linkNote, details].filter(Boolean).join('\n')
  return `- ${toolDisplayName(tool.name)}${summary ? `：${summary}` : ''}（${state}）${fullDetails ? `\n\n${fullDetails}\n` : ''}`
}

function shouldExportTool(tool: ChatMessage['tools'][number], includeDeliveryReceipts: boolean): boolean {
  return !tool.hidden && (includeDeliveryReceipts || tool.name !== 'deliver_files' || tool.state !== 'done' || Boolean(tool.error))
}

function serializeAssistantTimeline(
  message: ChatMessage,
  includeDeliveryReceipts: boolean
): string[] | null {
  if (!message.items.length) return null
  const toolsById = new Map(message.tools.map((tool) => [tool.id, tool]))
  const escalationLinks = pairEscalationRetryIds(message.tools)
  const parts: string[] = []
  let pendingThinking: string[] = []
  let pendingTools: string[] = []
  const flushThinking = (): void => {
    if (!pendingThinking.length) return
    parts.push(`<details>\n<summary>${t('conversation.s2.export.thinkingSummary')}</summary>\n\n${pendingThinking.join('\n\n')}\n\n</details>`)
    pendingThinking = []
  }
  const flushTools = (): void => {
    if (!pendingTools.length) return
    parts.push(`\n**${t('conversation.s2.export.toolCallsHeading')}**\n\n${pendingTools.join('\n')}`)
    pendingTools = []
  }
  for (const item of message.items) {
    if (item.kind === 'thinking') {
      const text = item.text.trim()
      if (!text) continue
      flushTools()
      pendingThinking.push(text)
      continue
    }
    if (item.kind === 'tool') {
      const tool = toolsById.get(item.id)
      if (!tool || !shouldExportTool(tool, includeDeliveryReceipts)) continue
      flushThinking()
      pendingTools.push(formatExportedToolLine(tool, includeDeliveryReceipts, escalationLinks.get(tool.id)))
      continue
    }
    if (item.kind === 'content' && item.text) {
      flushThinking()
      flushTools()
      parts.push(`\n${item.text}`)
    }
  }
  flushThinking()
  flushTools()
  return parts.length ? parts : null
}

/**
 * Serialize a set of chat messages in their supplied (usually chronological)
 * order. Copied and downloaded transcripts share headings, tool status and
 * diagnostic details.
 */
export function serializeMessages(selected: readonly ChatMessage[], { includeDeliveryReceipts = false } = {}): string {
  return selected
    .map((message) => {
      const peer = message.collaborationOrigin
      const parts: string[] = [peer
        ? `## ${peer.participantId.startsWith('child:') ? t('conversation.s2.export.subagent') : t('conversation.s2.export.otherAgent')} → ${peer.recipientParticipantId?.startsWith('root:') ? t('conversation.s2.export.mainAgent') : 'Agent'}`
        : message.childSenderId ? t('conversation.s2.export.headingSubagentToMain')
        : message.automationTrigger ? `## ${automationTriggerLabel(message.automationTrigger)}`
        : message.rootFollowup ? t('conversation.s2.export.headingUserFollowup')
        : message.role === 'user' ? t('conversation.s2.export.headingUser') : '## Agent']

      if (message.role !== 'user') {
        const timelineParts = serializeAssistantTimeline(message, includeDeliveryReceipts)
        if (timelineParts) {
          parts.push(...timelineParts)
          return parts.join('\n')
        }
      }

      if (message.thinking) {
        parts.push(`<details>\n<summary>${t('conversation.s2.export.thinkingSummary')}</summary>\n\n${message.thinking}\n\n</details>`)
      }

      if (message.role !== 'user') {
        const exportedTools = message.tools.filter((tool) => shouldExportTool(tool, includeDeliveryReceipts))
        if (exportedTools.length > 0) {
          const toolLines = exportedTools.map((tool) => formatExportedToolLine(tool, includeDeliveryReceipts))
          parts.push(`\n**${t('conversation.s2.export.toolCallsHeading')}**\n\n${toolLines.join('\n')}`)
        }
      }

      if (message.content) {
        // User messages may contain protocol/reference blocks that are only
        // useful to the engine; export the readable body instead.
        const rawText = message.role === 'user' && !peer && !message.childSenderId
          ? exportedUserText(message.automationTrigger ? stripInternalAutomationWrappers(message.content) : message.content)
          : message.content
        parts.push(`\n${rawText}`)
      }
      if (message.role === 'user' && !peer && message.attachments?.length) {
        parts.push(`\n**${t('conversation.s2.export.attachmentsHeading')}**\n\n${message.attachments.map(file =>
          `- ${file.referenceLabel ? `${file.referenceLabel}：` : ''}${file.name}（${file.path}）`).join('\n')}`)
      }
      return parts.join('\n')
    })
    .join('\n\n---\n\n')
}
