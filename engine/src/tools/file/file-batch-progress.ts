import type { AgentContext, ToolResult } from '../../core/agent-context/index.js'

/** Start only after whole-batch preflight. Count settled items, not their request indices. */
export function startFileBatchProgress(ctx: AgentContext, total: number): (result?: ToolResult) => void {
  const { currentToolCallId: toolCallId, emitFileBatchProgress: emit, signal } = ctx
  if (total <= 1 || typeof toolCallId !== 'string' || !toolCallId.trim() || !emit || signal?.aborted) return () => {}

  let processed = 0, nextUpdateAt = 0
  const report = () => {
    try {
      const pending: unknown = emit({ toolCallId, processed, total })
      if (pending instanceof Promise) void pending.catch(() => {})
    } catch { /* Progress is best-effort and must not affect the file operation. */ }
  }
  report()
  return (result?: ToolResult) => {
    if (signal?.aborted || result?.needsConfirmation || result?.status === 'waiting'
      || result?.status === 'cancelled' || result?.status === 'interrupted') return
    if (++processed >= total) return // Only the tool result signals completion.
    // Large deletes can produce many receipts at once. Drop intermediate updates, never queue them.
    if (total > 16) {
      const now = performance.now()
      if (now < nextUpdateAt) return
      nextUpdateAt = now + 100
    }
    report()
  }
}
