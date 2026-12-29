import { toolDisplayName } from '../../../core/engine/tool-labels'
import { t } from '@renderer/core/i18n'

interface HistorySearchArgs {
  query?: string
  messageId?: string
  messageIds?: string[]
  offset?: number
  contentOffset?: number
  toolArguments?: boolean
  imageIndex?: number
}

interface HistorySearchResultMessage {
  messageId?: string
  role?: string
  toolName?: string
  toolCallId?: string
  contentSource?: string
  content?: string
  contentOffset?: number
  contentChars?: number
  nextContentOffset?: number | null
}

interface HistorySearchResultPayload {
  messages: HistorySearchResultMessage[]
  totalMatches?: number
  missingMessageIds?: string[]
  filename?: string
}

export interface HistorySearchToolLike {
  args: string
  result?: string
}

const COMPACT_MAX_CHARS = 180

function formatNumber(value: number): string {
  return String(Math.max(0, Math.trunc(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function clampCompact(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > COMPACT_MAX_CHARS ? `${oneLine.slice(0, COMPACT_MAX_CHARS - 1)}…` : oneLine
}

function shortMessageId(id: string): string {
  const trimmed = id.trim()
  if (trimmed.length <= 16) return trimmed
  if (trimmed.startsWith('tool-result:')) {
    const tail = trimmed.slice(trimmed.lastIndexOf(':') + 1)
    if (tail && tail.length <= 16) return `…${tail}`
  }
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-6)}`
}

function parseArgs(argsJson: string): HistorySearchArgs | null {
  if (!argsJson) return null
  try {
    const raw: unknown = JSON.parse(argsJson)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const record = raw as Record<string, unknown>
    const parsed: HistorySearchArgs = {}
    if (typeof record.query === 'string' && record.query.trim()) parsed.query = record.query.trim()
    if (typeof record.messageId === 'string' && record.messageId.trim()) parsed.messageId = record.messageId.trim()
    if (Array.isArray(record.messageIds)) {
      const ids = record.messageIds
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map(item => item.trim())
      if (ids.length > 0) parsed.messageIds = [...new Set(ids)]
    }
    if (typeof record.offset === 'number' && Number.isSafeInteger(record.offset) && record.offset >= 0) parsed.offset = record.offset
    if (typeof record.contentOffset === 'number' && Number.isSafeInteger(record.contentOffset) && record.contentOffset >= 0) parsed.contentOffset = record.contentOffset
    if (record.toolArguments === true) parsed.toolArguments = true
    if (typeof record.imageIndex === 'number' && Number.isSafeInteger(record.imageIndex) && record.imageIndex >= 0) parsed.imageIndex = record.imageIndex
    return parsed
  } catch {
    return null
  }
}

function parseResult(resultJson?: string): HistorySearchResultPayload | null {
  if (!resultJson) return null
  try {
    const raw: unknown = JSON.parse(resultJson)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const record = raw as Record<string, unknown>
    if (!Array.isArray(record.messages)) return null
    const messages = record.messages.filter(
      (item): item is HistorySearchResultMessage => Boolean(item) && typeof item === 'object' && !Array.isArray(item),
    )
    const missingMessageIds = Array.isArray(record.missingMessageIds)
      ? record.missingMessageIds.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : undefined
    return {
      messages,
      totalMatches: typeof record.totalMatches === 'number' && Number.isFinite(record.totalMatches) ? record.totalMatches : undefined,
      missingMessageIds,
      filename: typeof record.filename === 'string' ? record.filename : undefined,
    }
  } catch {
    return null
  }
}

function roleLabel(role?: string): string {
  switch (role) {
    case 'user': return t('conversation.s1.historySearch.roleUser')
    case 'assistant': return t('conversation.s1.historySearch.roleAssistant')
    case 'tool': return t('conversation.s1.historySearch.roleTool')
    case 'system': return t('conversation.s1.historySearch.roleSystem')
    default: return t('conversation.s1.historySearch.roleHistory')
  }
}

function sourceLabel(message: HistorySearchResultMessage): string {
  const toolName = typeof message.toolName === 'string' && message.toolName.trim() ? message.toolName.trim() : undefined
  if (message.contentSource === 'tool_arguments') {
    return toolName ? t('conversation.s1.historySearch.toolRawArgsNamed', { tool: toolDisplayName(toolName) }) : t('conversation.s1.historySearch.toolRawArgs')
  }
  if (toolName) {
    const label = toolDisplayName(toolName)
    return message.role === 'tool' ? t('conversation.s1.historySearch.toolResultNamed', { tool: label }) : label
  }
  return roleLabel(message.role)
}

function charRangeLabel(message: HistorySearchResultMessage): string {
  const offset = typeof message.contentOffset === 'number' && message.contentOffset >= 0 ? message.contentOffset : undefined
  const total = typeof message.contentChars === 'number' && message.contentChars >= 0 ? message.contentChars : undefined
  const length = typeof message.content === 'string' ? message.content.length : undefined
  const hasNext = typeof message.nextContentOffset === 'number'
  if (offset !== undefined && total !== undefined && length !== undefined) {
    if (total === 0) return t('conversation.s1.historySearch.zeroChars')
    const end = Math.min(total, offset + length)
    if (offset === 0 && !hasNext && end >= total) return t('conversation.s1.historySearch.totalChars', { total: formatNumber(total) })
    if (!hasNext && end >= total) return t('conversation.s1.historySearch.charRangeLastPage', { start: formatNumber(offset), end: formatNumber(end), total: formatNumber(total) })
    return t('conversation.s1.historySearch.charRange', { start: formatNumber(offset), end: formatNumber(end), total: formatNumber(total) })
  }
  if (offset !== undefined && offset > 0) return t('conversation.s1.historySearch.fromCharOffset', { offset: formatNumber(offset) })
  return ''
}

function formatMessageDetailLine(message: HistorySearchResultMessage): string {
  const id = typeof message.messageId === 'string' && message.messageId.trim() ? message.messageId.trim() : t('conversation.s1.historySearch.unknownId')
  const range = charRangeLabel(message)
  const next = typeof message.nextContentOffset === 'number' ? t('conversation.s1.historySearch.nextPageSuffix', { offset: formatNumber(message.nextContentOffset) }) : ''
  return `- ${sourceLabel(message)} [${id}]${range ? ` · ${range}` : ''}${next}`
}

/** Parameter-only summary for streaming states, exports, and secondary views. */
export function historySearchArgsSummary(argsJson: string, full = false): string {
  const args = parseArgs(argsJson)
  if (!args) return ''
  if (args.query) {
    const offsetPart = args.offset && args.offset > 0 ? t('conversation.s1.historySearch.fromItemOffsetDot', { index: formatNumber(args.offset + 1) }) : ''
    const text = `"${args.query}"${offsetPart}`
    return full ? text : clampCompact(text)
  }
  if (args.messageIds && args.messageIds.length > 0) {
    const header = t('conversation.s1.historySearch.messageCount', { count: args.messageIds.length })
    if (!full) return header
    return `${header}\n${args.messageIds.map(id => `- ${id}`).join('\n')}`
  }
  if (args.messageId) {
    const prefix = args.toolArguments
      ? t('conversation.s1.historySearch.rawArgs')
      : args.imageIndex !== undefined
        ? t('conversation.s1.historySearch.originalImage', { index: args.imageIndex })
        : t('conversation.s1.historySearch.roleHistory')
    const idPart = full ? args.messageId : shortMessageId(args.messageId)
    const offsetPart = args.contentOffset && args.contentOffset > 0 ? t('conversation.s1.historySearch.fromCharOffset', { offset: formatNumber(args.contentOffset) }) : ''
    const text = [prefix, idPart, offsetPart].filter(Boolean).join(' · ')
    return full ? text : clampCompact(text)
  }
  return ''
}

/**
 * Human-readable source and pagination summary for `search_history`.
 * Uses settled tool receipts when available, and degrades cleanly to argument-only
 * summaries during streaming or for older receipts without `toolName`.
 */
export function historySearchSummary(tool: HistorySearchToolLike, full = false): string {
  const args = parseArgs(tool.args)
  const result = parseResult(tool.result)
  if (!result) return historySearchArgsSummary(tool.args, full)

  if (args?.query) {
    const total = result.totalMatches ?? result.messages.length
    const offsetPart = args.offset && args.offset > 0 ? t('conversation.s1.historySearch.fromItemOffsetParen', { index: formatNumber(args.offset + 1) }) : ''
    const header = t('conversation.s1.historySearch.queryMatchHeader', { query: args.query, total: formatNumber(total), offsetPart })
    if (!full || result.messages.length === 0) return full ? header : clampCompact(header)
    return `${header}\n${result.messages.map(formatMessageDetailLine).join('\n')}`
  }

  if (args?.imageIndex !== undefined) {
    const message = result.messages[0]
    const label = message ? t('conversation.s1.historySearch.sourceOriginalImage', { source: sourceLabel(message), index: args.imageIndex }) : t('conversation.s1.historySearch.originalImage', { index: args.imageIndex })
    const id = message?.messageId ?? args.messageId
    if (!full) {
      return clampCompact([label, id ? shortMessageId(id) : ''].filter(Boolean).join(' · '))
    }
    return [
      label,
      id ? t('conversation.s1.historySearch.messageIdLine', { id }) : '',
      result.filename ? t('conversation.s1.historySearch.imageLine', { filename: result.filename }) : '',
    ].filter(Boolean).join('\n')
  }

  const missing = result.missingMessageIds ?? []
  const isBatch = Boolean(args?.messageIds && args.messageIds.length > 0) || result.messages.length > 1 || missing.length > 0
  if (isBatch) {
    if (result.messages.length === 0 && missing.length > 0) {
      const header = t('conversation.s1.historySearch.missedHistoryCount', { count: missing.length })
      return full ? `${header}\n${t('conversation.s1.historySearch.missedLine', { ids: missing.join(', ') })}` : header
    }
    const uniqueSources = [...new Set(result.messages.map(sourceLabel))]
    const sep = t('conversation.s1.historySearch.listSeparator')
    const sourcePreview = uniqueSources.length <= 2
      ? uniqueSources.join(sep)
      : t('conversation.s1.historySearch.sourcePreviewMore', { items: uniqueSources.slice(0, 2).join(sep) })
    const returnedChars = result.messages.reduce(
      (sum, item) => sum + (typeof item.content === 'string' ? item.content.length : 0),
      0,
    )
    const hasPending = result.messages.some(item => typeof item.nextContentOffset === 'number')
    const base = sourcePreview
      ? t('conversation.s1.historySearch.batchHistoryWithSources', { count: result.messages.length, sources: sourcePreview })
      : t('conversation.s1.historySearch.batchHistory', { count: result.messages.length })
    const header = [
      base,
      returnedChars > 0 ? t('conversation.s1.historySearch.totalChars', { total: formatNumber(returnedChars) }) : '',
      hasPending ? t('conversation.s1.historySearch.hasMorePages') : '',
      missing.length > 0 ? t('conversation.s1.historySearch.missingCount', { count: missing.length }) : '',
    ].filter(Boolean).join(' · ')
    if (!full) return clampCompact(header)
    return [
      header,
      ...result.messages.map(formatMessageDetailLine),
      missing.length > 0 ? t('conversation.s1.historySearch.missedLine', { ids: missing.join(', ') }) : '',
    ].filter(Boolean).join('\n')
  }

  const message = result.messages[0]
  if (!message) {
    if (args?.messageId) {
      const text = t('conversation.s1.historySearch.notFoundWithId', { id: full ? args.messageId : shortMessageId(args.messageId) })
      return full ? text : clampCompact(text)
    }
    return historySearchArgsSummary(tool.args, full)
  }

  const label = sourceLabel(message)
  const id = message.messageId ?? args?.messageId
  const range = charRangeLabel(message)
  if (!full) {
    return clampCompact([label, id ? shortMessageId(id) : '', range].filter(Boolean).join(' · '))
  }
  return [
    [label, range].filter(Boolean).join(' · '),
    id ? t('conversation.s1.historySearch.messageIdLine', { id }) : '',
    typeof message.nextContentOffset === 'number' ? t('conversation.s1.historySearch.nextOffsetLine', { offset: formatNumber(message.nextContentOffset) }) : '',
  ].filter(Boolean).join('\n')
}
