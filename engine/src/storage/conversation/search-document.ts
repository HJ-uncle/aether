import type { Message } from '../../core/agent-context/types.js'
import type { HistoryBlobStore } from './history-blobs.js'
import type { IndexedMessage } from './search-index-repo.js'
import { extractMessageText, metadataTurnRun } from './search-text.js'

/** Keep live search, the in-memory projection and both index writers on the same visible text. */
export function searchDocument(message: Message & { conversationId?: string }, fallbackId: string): IndexedMessage | null {
  if (message.role !== 'user' && message.role !== 'assistant') return null
  const content = extractMessageText(message.content)
  if (!content) return null
  return {
    messageId: message.id || fallbackId,
    role: message.role,
    content,
    ...metadataTurnRun(message, message.conversationId),
    ...(typeof message.createdAt === 'number' && Number.isFinite(message.createdAt) ? { createdAt: message.createdAt } : {}),
  }
}

/** A message stores fields under payload; edits store the same fields at the top level. */
export function hydrateSearchRow<T extends { tenantId: string; payload?: unknown; content?: unknown }>(
  blobs: HistoryBlobStore, row: T, tenantId: string,
): T {
  return blobs.hydrateDeferred(row, tenantId, path => {
    const start = path[0] === 'payload' ? 1 : 0
    const field = path[start]
    if (field === 'metadata') return path.length > start + 1 && !['turnId', 'runId', 'rootRunId'].includes(String(path[start + 1]))
    if (field !== 'content') return true
    if (path.length === start + 1) return false
    const parts = start ? (row.payload as { content?: unknown })?.content : row.content
    const index = path[start + 1]
    if (!Array.isArray(parts) || typeof index !== 'number') return false
    const part = parts[index]
    return path[start + 2] !== 'text' || (part?.type !== 'text' && part?.type !== 'input_text')
  }).row
}
