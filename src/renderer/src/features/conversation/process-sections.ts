import type { EngineFileChange } from '@shared/ipc'
import { normalizeFilePathKey } from '@renderer/core/engine/tool-file-changes'
import type { SessionPresentationSegment } from './message-timeline'
import { sessionToolChanges, sessionToolKind } from './tool-presentation'
import { sessionActivityState } from './inline-activity-state'

export type ProcessItem = Extract<SessionPresentationSegment, { kind: 'process' }>['segments'][number]
export type ProcessSection = {
  kind: 'section'
  key: string
  segments: ProcessItem[]
  toolCount: number
  activityCount: number
  fileChangeCount: number
  thinkingCount: number
}
export type ProcessSectionEntry = ProcessSection | Extract<ProcessItem, { kind: 'content' | 'followup' }>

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
  return sections.some(item => item.kind === 'section' && item.toolCount > 0 && item.segments.some(segment => {
    const tools = segment.kind === 'tool' ? [segment.tool]
      : segment.kind === 'tools' || segment.kind === 'collaboration' ? segment.tools : []
    return tools.some(tool => ['running', 'waiting'].includes(sessionActivityState(tool)))
  }))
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
    if (item.kind === 'content' || item.kind === 'followup') {
      section = undefined
      result.push(item)
      continue
    }
    if (!section) {
      changedPaths = new Set<string>()
      section = { kind: 'section', key: item.key, segments: [], toolCount: 0, activityCount: 0, fileChangeCount: 0, thinkingCount: 0 }
      result.push(section)
    }
    section.segments.push(item)
    if (item.kind === 'thinking') section.thinkingCount += Number(Boolean(item.text.trim()))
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
  }
  return result
}
