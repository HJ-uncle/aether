import { t } from '@renderer/core/i18n'
import type { ToolActivity } from '@renderer/core/engine/useChat'

export type ToolProgressInfo =
  | { kind: 'determinate'; processed: number; total: number; ratio: number; label: string; ariaLabel: string }
  | { kind: 'preparing'; label: string; ariaLabel: string }
  | { kind: 'indeterminate'; label?: string; ariaLabel: string }

const EDIT_TOOLS = new Set(['edit_file', 'write_file', 'office_document'])
const BATCH_FILE_TOOLS = new Set(['edit_file', 'write_file', 'read_file', 'delete_file', 'office_inspect'])
const SEARCH_TOOLS = new Set(['grep', 'glob', 'list_files', 'codegraph', 'search_history'])
const QUERY_TOOLS = new Set(['web_fetch', 'http_request'])

function hasMultiItemBatchArgs(tool: ToolActivity): boolean {
  if (!BATCH_FILE_TOOLS.has(tool.name) || !tool.args) return false
  try {
    const parsed: unknown = JSON.parse(tool.args)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    const fields = parsed as Record<string, unknown>
    if (Array.isArray(fields.files) && fields.files.length >= 2) return true
    if (Array.isArray(fields.paths) && fields.paths.length >= 2) return true
  } catch { /* Incomplete JSON while streaming arguments is handled by preparingArgs. */ }
  return false
}

export function sessionToolProgress(
  tool: ToolActivity,
  state: ToolActivity['state'] = tool.state
): ToolProgressInfo | undefined {
  if (state !== 'running') return undefined
  const batch = tool.batchProgress
  if (
    batch &&
    Number.isSafeInteger(batch.processed) &&
    Number.isSafeInteger(batch.total) &&
    batch.total >= 2 &&
    batch.processed >= 0 &&
    batch.processed < batch.total
  ) {
    const label = t('conversation.core.toolProgress.processed', {
      processed: batch.processed,
      total: batch.total
    })
    return {
      kind: 'determinate',
      processed: batch.processed,
      total: batch.total,
      ratio: batch.processed / batch.total,
      label,
      ariaLabel: label
    }
  }
  if (tool.preparingArgs) {
    const label = EDIT_TOOLS.has(tool.name)
      ? t('conversation.core.toolProgress.preparingEdit')
      : t('conversation.core.toolProgress.preparingParams')
    return { kind: 'preparing', label, ariaLabel: label }
  }
  if (SEARCH_TOOLS.has(tool.name)) {
    const label = t('conversation.core.toolProgress.searching')
    return { kind: 'indeterminate', label, ariaLabel: label }
  }
  if (QUERY_TOOLS.has(tool.name)) {
    const label = t('conversation.core.toolProgress.querying')
    return { kind: 'indeterminate', label, ariaLabel: label }
  }
  if (hasMultiItemBatchArgs(tool)) {
    return {
      kind: 'indeterminate',
      ariaLabel: t('conversation.core.toolProgress.processingBatch')
    }
  }
  return undefined
}
