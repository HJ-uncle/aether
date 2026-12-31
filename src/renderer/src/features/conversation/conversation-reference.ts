import { buildConversationLink, parseConversationLink, type ConversationLink } from '@shared/conversation-link'
import { t } from '@renderer/core/i18n'
import { request } from '@renderer/core/engine/client'
import { assertEngineSource, getEngineSource, getEngineStorageKey } from '@renderer/core/engine/source'
import { cacheDisplayHistory, checkDisplayHistory, type DisplayHistoryPage } from '@renderer/core/engine/display-history'
import { restoreChatSnapshot, type ChatRecoverySnapshot } from '@renderer/core/engine/chat-recovery'
import { finalAnswerForMessage } from '@renderer/core/engine/final-result'
import { applyRootRuns } from '@renderer/core/engine/root-run-state'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import { writeClipboardText } from '@renderer/core/clipboard'
import { toast } from '@renderer/core/toast'
import type { ContextMenuItem } from '@renderer/ui/ContextMenu'
import { sessionConversationGroups } from './conversation-turns'
import { sessionGroupedDisplayTurns } from './message-nav'
import { serializeMessages } from './shared/message-export'
import { userMessageText, type Mention } from './shared/mention-context'
import { getSessionState, type SessionTask } from '../sessions/state'
import { sessionMessagePresentation, sessionMessageTimeline } from './message-timeline'

const REFERENCE_LIMIT = 60_000
const COPY_LIMIT = 2_000_000

export function conversationLinkTask(link: ConversationLink): SessionTask {
  if (link.source !== getEngineStorageKey()) throw new Error(t('conversation.core.reference.wrongSource'))
  const task = getSessionState(link.source).tasks.find(item => item.id === link.sessionId)
  if (!task) throw new Error(t('conversation.core.reference.sessionNotFound'))
  return task
}

async function displayPage(link: ConversationLink, epoch: number, anchor?: string): Promise<DisplayHistoryPage | null> {
  conversationLinkTask(link)
  assertEngineSource(epoch)
  const response = await request<unknown>({ method: 'GET', path: '/conversation/display',
    query: { sessionId: link.sessionId, limit: '10', groupRootFollowups: 'true', ...(anchor ? { anchorMessageId: anchor } : {}) } })
  assertEngineSource(epoch)
  conversationLinkTask(link)
  if (!response.ok) {
    if ([404, 405, 501, 50101].includes(response.code)) return null
    throw new Error(response.message || t('conversation.core.reference.loadDisplayFailed'))
  }
  return checkDisplayHistory(response.data, anchor, 10)
}

/** References quote visible requests and answers, never tool instructions or reasoning dumps. */
function referenceTurn(messages: ChatMessage[], sessionId: string): string {
  const requests = messages.flatMap(message => {
    if (message.role !== 'user' || message.collaborationOrigin || message.childSenderId) return []
    const text = userMessageText(message.content)
    return text ? [t(message.rootFollowup ? 'conversation.core.reference.turnUserFollowup' : 'conversation.core.reference.turnUser', { text })] : []
  })
  const answer = messages.findLast(message => message.role === 'assistant' && message.status === 'done' && finalAnswerForMessage(message, sessionId) !== false)
  const final = answer ? sessionMessagePresentation(sessionMessageTimeline(answer), undefined, finalAnswerForMessage(answer, sessionId), false)
    .flatMap(segment => segment.kind === 'answer' ? [segment.text] : []).join('\n\n') : ''
  if (!requests.length && !final) return ''
  return [...requests, ...(final ? [t('conversation.core.reference.turnAssistant', { text: final })] : [t('conversation.core.reference.noFinalReply')])].join('\n\n')
}

async function referenceSnapshot(link: ConversationLink, epoch: number): Promise<ChatRecoverySnapshot> {
  assertEngineSource(epoch)
  const response = await request<ChatRecoverySnapshot>({ method: 'GET', path: '/chat/snapshot', query: { sessionId: link.sessionId } })
  assertEngineSource(epoch)
  conversationLinkTask(link)
  const snapshot = response.data
  if (!response.ok || snapshot?.schemaVersion !== 1 || snapshot.sessionId !== link.sessionId || !Array.isArray(snapshot.history) || !Array.isArray(snapshot.projection) || !Array.isArray(snapshot.runs))
    throw new Error(response.message || t('conversation.core.reference.loadHistoryFailed'))
  return snapshot
}

export async function resolveConversationReference(url: string): Promise<{ mention: Mention; notice: string }> {
  const link = parseConversationLink(url)
  if (!link) throw new Error(t('conversation.core.reference.invalidLink'))
  const task = conversationLinkTask(link), epoch = getEngineSource()
  const page = await displayPage(link, epoch)
  const snapshot = await referenceSnapshot(link, epoch)
  let turns: string[], scope: string
  if (page) {
    // A later success status must never promote an earlier progress paragraph
    // to a final answer. Pin the transcript across the separate status read.
    const confirmed = await displayPage(link, epoch)
    if (!confirmed || confirmed.revision !== page.revision || confirmed.mutationRevision !== page.mutationRevision)
      throw new Error(t('conversation.core.reference.changedWhileReferencing'))
    const cache = cacheDisplayHistory(link.sessionId, page)
    const current = snapshot.executionRun ?? snapshot.run
    const runs = [...snapshot.runs.filter(run => run.runId !== current?.runId), ...(current ? [current] : [])]
    const groups = sessionConversationGroups(page.loadedTurnIds.flatMap(id => applyRootRuns(cache.bodies.get(id) ?? [], runs)))
    turns = groups.map(group => referenceTurn(group.messages, link.sessionId)).filter(Boolean)
    const total = sessionGroupedDisplayTurns(groups, page.turns)?.length ?? page.turns.length
    scope = page.completeness === 'sqlite_compacted'
      ? t('conversation.core.reference.scopeRecentCompacted', { recent: turns.length, total })
      : t('conversation.core.reference.scopeRecent', { recent: turns.length, total })
  } else {
    // Older engines only expose a recovery view. Name its limits explicitly.
    const messages = restoreChatSnapshot(snapshot).messages
    turns = sessionConversationGroups(messages).slice(-10).map(group => referenceTurn(group.messages, link.sessionId)).filter(Boolean)
    scope = t('conversation.core.reference.scopeLegacy')
  }
  if (!turns.length) throw new Error(t('conversation.core.reference.emptySession'))
  let body = turns.join('\n\n---\n\n')
  if (body.length > REFERENCE_LIMIT) {
    body = t('conversation.core.reference.truncatedPrefix') + '\n' + body.slice(-REFERENCE_LIMIT)
    scope += t('conversation.core.reference.truncatedScopeSuffix')
  }
  const notice = t('conversation.core.reference.notice', { title: task.title, scope })
  return { mention: { source: 'conversation', path: buildConversationLink(link), displayText: task.title,
    content: t('conversation.core.reference.mentionContent', { title: task.title, scope, body }) }, notice }
}

async function conversationMarkdown(link: ConversationLink, title: string): Promise<string> {
  const epoch = getEngineSource()
  const first = await displayPage(link, epoch)
  if (!first) throw new Error(t('conversation.core.reference.markdownUnsupportedEngine'))
  if (first.completeness !== 'complete') throw new Error(t('conversation.core.reference.markdownCompacted'))
  if (first.turns.length > 1000) throw new Error(t('conversation.core.reference.markdownTooManyTurns'))
  let cache = cacheDisplayHistory(link.sessionId, first)
  let size = serializeMessages([...cache.bodies.values()].flat()).length
  for (let index = 0; index < Math.max(0, first.turns.length - 10); index += 10) {
    const page = await displayPage(link, epoch, first.turns[index].userMessageId)
    if (!page || page.revision !== first.revision || page.mutationRevision !== first.mutationRevision || page.completeness !== 'complete')
      throw new Error(t('conversation.core.reference.changedWhileCopying'))
    cache = cacheDisplayHistory(link.sessionId, page, cache)
    // The last page can overlap the initial recent-ten window. Count each turn once.
    size = serializeMessages([...cache.bodies.values()].flat()).length
    if (size > COPY_LIMIT) throw new Error(t('conversation.core.reference.markdownTooLarge'))
  }
  if (size > COPY_LIMIT) throw new Error(t('conversation.core.reference.markdownTooLarge'))
  assertEngineSource(epoch)
  conversationLinkTask(link)
  return `# ${title}\n\n${serializeMessages(first.turns.flatMap(turn => cache.bodies.get(turn.userMessageId) ?? []))}`
}

export function sessionTaskCopyMenu(task: SessionTask): ContextMenuItem {
  const link: ConversationLink = { sessionId: task.id, mode: 'work', source: getEngineStorageKey() }
  const copy = (getText: () => string | Promise<string>, success: string): void => {
    void (async () => {
      conversationLinkTask(link)
      const text = await getText()
      conversationLinkTask(link)
      await writeClipboardText(text)
      toast.success(success)
    })().catch(error => toast.error(error instanceof Error ? error.message : t('conversation.core.reference.copyFailed')))
  }
  return { id: 'copy', label: t('conversation.core.reference.copy'), onSelect: () => {}, children: [
    { id: 'copy-link', label: t('conversation.core.reference.copyLink'), onSelect: () => copy(() => buildConversationLink(link), t('conversation.core.reference.copyLinkSuccess')) },
    { id: 'copy-markdown', label: t('conversation.core.reference.copyMarkdown'), onSelect: () => copy(() => conversationMarkdown(link, task.title), t('conversation.core.reference.copyMarkdownSuccess')) },
    { id: 'copy-workspace', label: t('conversation.core.reference.copyWorkspace'), disabled: !task.workspacePath, onSelect: () => copy(() => task.workspacePath ?? '', t('conversation.core.reference.copyWorkspaceSuccess')) }
  ] }
}
