import type { RootRun } from '../../../../../shared/root-run'
import type { ChatMessage, ChatAttachment } from '../../../core/engine/useChat'
import { t } from '../../../core/i18n'
import { buildMentionMessage, type Mention } from './mention-context'

/** True only when the latest visible assistant turn (or bound run when idle) has finished. */
export function isSessionRunTerminal(controller: {
  currentRun?: Pick<RootRun, 'status'> | undefined
  launching?: boolean
  streaming?: boolean
  messages: readonly Pick<ChatMessage, 'role' | 'run'>[]
}): boolean {
  if (controller.launching) return false
  const latestAssistant = controller.messages.findLast(item => item.role === 'assistant')
  if (latestAssistant?.run) return !['running', 'waiting'].includes(latestAssistant.run.status)
  // A freshly dispatched turn renders an optimistic assistant bubble with streaming=true
  // before the engine emits the new run frame; never let the previous terminal run win.
  if (controller.streaming) return false
  return Boolean(controller.currentRun && !['running', 'waiting'].includes(controller.currentRun.status))
}

/** An unresolved capability probe is not a refusal. Submit performs its own
 * authoritative check before posting, so an early Enter must not disappear. */
export function rootFollowupCanSubmit(active: boolean, capability: boolean | undefined): boolean {
  return active && capability !== false
}

/** The composer may only target the run independently bound to this session. */
export function rootFollowupRun(messages: readonly Pick<ChatMessage, 'run' | 'runId'>[], sessionId: string | null, runId: string | undefined): RootRun | undefined {
  if (!sessionId || !runId) return undefined
  let latest: RootRun | undefined
  for (const message of messages) {
    const run = message.run
    if (!run || run.sessionId !== sessionId || run.runId !== runId || (message.runId && message.runId !== runId)) continue
    if (!latest || run.version > latest.version) latest = run
  }
  return latest
}

/** Attachments travel as reference metadata only; older engines reject them
 * outright, so they must be deferred instead of silently dropped. */
function attachmentLimitation(attachments: readonly ChatAttachment[], attachmentsSupported: boolean | undefined): string {
  if (!attachments.length) return ''
  if (attachmentsSupported === false) return t('conversation.s2.followup.attachmentUnsupported')
  // The controller contract addresses attachments by workspace-relative path.
  // A remote upload token has no such path, so it cannot ride the immediate channel.
  return attachments.some(file => file.remoteUploadId) ? t('conversation.s2.followup.remoteAttachmentNextTurn') : ''
}

export function rootFollowupAttachmentRequiresNextTurn(
  attachments: readonly Pick<ChatAttachment, 'remoteUploadId'>[] = [],
  attachmentsSupported?: boolean,
  remote = false
): boolean {
  return remote || attachmentsSupported === false || attachments.some(file => Boolean(file.remoteUploadId))
}

/**
 * Pick a safe default delivery mode while a turn is running.
 * Keep healthy text/code runs on 'current' (immediate follow-up), but automatically
 * prefer 'next' (queue for next turn) when the active run already has tool/sandbox
 * failures, delivered/failed image batches, or pending queued follow-ups — preventing
 * fresh user requests from polluting an already complex or errored run context.
 * Waiting-approval runs stay on 'current' so the user resolves the approval card first.
 */
export function defaultRunningDeliveryMode(input: {
  messages: readonly Pick<ChatMessage, 'role' | 'runId' | 'tools' | 'finalResult'>[]
  run?: Pick<RootRun, 'runId' | 'status' | 'imageBatch'>
  queuedCount?: number
}): 'current' | 'next' {
  const { messages, run, queuedCount = 0 } = input
  if (!run || run.status === 'waiting') return 'current'
  if (queuedCount > 0) return 'next'
  if (run.imageBatch?.frames?.length) return 'next'
  const activeAssistant = messages.findLast((item) => item.role === 'assistant' && (!item.runId || item.runId === run.runId))
  if (!activeAssistant) return 'current'
  if (activeAssistant.finalResult?.presentation === 'generated-image') return 'next'
  if (activeAssistant.tools.some((tool) => tool.state === 'error' || Boolean(tool.commandJob?.sandbox?.blocked || tool.commandJob?.sandbox?.blockedCategory))) {
    return 'next'
  }
  return 'current'
}

export function rootFollowupLimitation(mentions: readonly Mention[], attachments: readonly ChatAttachment[], resourceChanges = false, attachmentsSupported: boolean | undefined = true): string {
  const attachmentIssue = attachmentLimitation(attachments, attachmentsSupported)
  if (attachmentIssue) return attachmentIssue
  if (mentions.some(item => item.source === 'agent')) return t('conversation.s2.followup.agentMentionNextTurn')
  if (resourceChanges) return t('conversation.s2.followup.resourceChangeNextTurn')
  return ''
}

export function rootFollowupMessage(text: string, mentions: readonly Mention[], attachments: readonly ChatAttachment[], resourceChanges = false, attachmentsSupported: boolean | undefined = true): string {
  const limitation = rootFollowupLimitation(mentions, attachments, resourceChanges, attachmentsSupported)
  if (limitation) throw new Error(limitation)
  return buildMentionMessage(text, mentions)
}
