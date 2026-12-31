import type { JSX } from 'react'
import { t, useT } from '@renderer/core/i18n'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import type { ChatFileContext } from '../conversation/shared/chat-link'
import { InlineActivity } from '../conversation/InlineActivity'
import { SessionSubagentCompactContext } from './SubagentCard'
import './collaboration-summary.css'

// Count known child sessions, not tool calls: retries and follow-ups can reuse a child.
export function collaborationSummary(sessionId: string, tools: ToolActivity[], reports: number): string {
  const agents = new Set<string>()
  for (const tool of tools) {
    if (tool.subagentDeletion) continue
    const child = tool.subagent ?? tool.subagentRef?.identity
    if (child?.parentSessionId === sessionId && child.parentToolCallId === tool.id && child.childSessionId) {
      agents.add(child.childSessionId)
    }
  }
  return [
    agents.size ? t('conversation.core.todo.agents', { count: agents.size }) : '',
    reports ? t('conversation.core.todo.reports', { count: reports }) : ''
  ].filter(Boolean).join(' · ')
}

/** The owning process already supplies disclosure. Completed collaboration
 * shares its ordinary receipt rows without adding another section to open. */
export function CollaborationSummary({ tools, fileContext, revealTool, turnRunning, active, readOnly = false }: {
  tools: ToolActivity[]
  fileContext: ChatFileContext
  revealTool: { toolId: string; revision: number } | null
  turnRunning?: boolean
  active: boolean
  readOnly?: boolean
}): JSX.Element {
  const t = useT()
  return <section className="work-collaboration-summary" aria-label={t('collaboration.summary.ariaLabel')} data-collaboration-count={tools.length}>
    <SessionSubagentCompactContext.Provider value={true}>
      <InlineActivity tools={tools} fileContext={fileContext} revealTool={revealTool}
        expanded turnRunning={turnRunning} active={active} readOnly={readOnly} />
    </SessionSubagentCompactContext.Provider>
  </section>
}
