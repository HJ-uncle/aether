import type { EngineFileChange } from '@shared/ipc'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { normalizeFilePathKey } from '@renderer/core/engine/tool-file-changes'
import type { SessionPresentationSegment } from './message-timeline'
import { sessionToolChanges, sessionToolKind } from './tool-presentation'
import { sessionActivityState } from './inline-activity-state'
import { linkSandboxEscalationChains, type SandboxEscalationChainSegment } from './sandbox-escalation-chain'

export type ProcessItem = Extract<SessionPresentationSegment, { kind: 'process' }>['segments'][number]
export type ProcessSectionSegment = ProcessItem | SandboxEscalationChainSegment
export type ProcessSection = {
  kind: 'section'
  key: string
  segments: ProcessSectionSegment[]
  toolCount: number
  activityCount: number
  fileChangeCount: number
  thinkingCount: number
  narrationCount?: number
}
export type ProcessSectionEntry = ProcessSection | Extract<ProcessItem, { kind: 'content' | 'followup' }>

export function processSectionSegmentTools(segment: ProcessSectionSegment): ToolActivity[] {
  if (segment.kind === 'tool') return [segment.tool]
  if (segment.kind === 'tools' || segment.kind === 'collaboration') return segment.tools
  if (segment.kind === 'escalation-chain') return [segment.blocked, segment.retry]
  return []
}

/** Latest visible stage in a process timeline. New prose ends the previous stage
 * even before the next tool arrives; hidden reasoning never takes over an earlier stage. */
export function latestProcessSection(
  sections: readonly ProcessSectionEntry[],
  thinkingOpen: boolean
): ProcessSection | undefined {
  const latest = sections.findLast(item => item.kind !== 'section' || item.toolCount > 0 || (thinkingOpen && item.thinkingCount > 0))
  return latest?.kind === 'section' ? latest : undefined
}

/** Whether any rendered ProcessSection already displays a live running indicator
 * on its collapsible header during an active turn. */
export function hasRunningProcessSection(
  sections: readonly ProcessSectionEntry[],
  thinkingOpen: boolean
): boolean {
  const latest = latestProcessSection(sections, thinkingOpen)
  if (latest && latest.toolCount > 0) return true
  return sections.some(item => item.kind === 'section' && item.toolCount > 0 && item.segments.some(segment =>
    processSectionSegmentTools(segment).some(tool => ['running', 'waiting'].includes(sessionActivityState(tool)))
  ))
}

/** Prose and user follow-ups are reading boundaries, not part of a tool summary.
 * Stable source keys keep a growing run from resetting a reader's disclosure. */
export function sessionProcessSections(
  items: readonly ProcessItem[],
  sessionId = '',
  receiptParentSessionId?: string,
  extraChangesByToolId?: ReadonlyMap<string, readonly EngineFileChange[]>
): Array<ProcessSection | Extract<ProcessItem, { kind: 'content' | 'followup' }>> {
  const result: ReturnType<typeof sessionProcessSections> = []
  let section: ProcessSection | undefined
  let changedPaths = new Set<string>()
  for (const item of items) {
    // Explicit process narration (Turn -> Item `role: 'process'`) stays folded inside
    // the collapsible process section instead of breaking out onto the main answer canvas.
    if (item.kind === 'followup' || (item.kind === 'content' && item.role !== 'process')) {
      section = undefined
      result.push(item)
      continue
    }
    if (!section) {
      changedPaths = new Set<string>()
      section = { kind: 'section', key: item.key, segments: [], toolCount: 0, activityCount: 0, fileChangeCount: 0, thinkingCount: 0, narrationCount: 0 }
      result.push(section)
    }
    section.segments.push(item)
    if (item.kind === 'thinking') section.thinkingCount += Number(Boolean(item.text.trim()))
    else if (item.kind === 'content') section.narrationCount = (section.narrationCount ?? 0) + Number(Boolean(item.text.trim()))
    else {
      const tools = item.kind === 'tool' ? [item.tool] : item.tools
      section.toolCount += tools.length
      for (const tool of tools) {
        const changes = (tool.change || tool.changes?.length) &&
          (tool.metadata?.archiveOutputOnly === true || sessionToolKind(tool) === 'file-change')
          ? sessionToolChanges(tool, sessionId, receiptParentSessionId) : []
        for (const change of changes) {
          if (typeof change.path === 'string' && change.path.trim()) {
            changedPaths.add(normalizeFilePathKey(change.path))
          }
        }
        const extra = extraChangesByToolId?.get(tool.id)
        if (extra) {
          for (const change of extra) {
            if (typeof change.path === 'string' && change.path.trim()) {
              changedPaths.add(normalizeFilePathKey(change.path))
            }
          }
        }
        // One invocation can render many file receipts, but it is still one step.
        section.fileChangeCount = changedPaths.size
        section.activityCount += Math.max(1, changes.length)
      }
    }
    // Fold sandbox-blocked commands and their immediate unsandboxed host retries into
    // one expandable chain inside each ProcessSection.
  }
  for (const entry of result) {
    if (entry.kind === 'section') {
      entry.segments = linkSandboxEscalationChains(entry.segments as ProcessItem[])
    }
  }
  return result
}
