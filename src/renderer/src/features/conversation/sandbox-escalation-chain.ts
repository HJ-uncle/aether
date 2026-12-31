import { isCommandTool } from '@shared/command-receipt'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { isCommandJobSandboxBlocked } from '@renderer/core/engine/command-job-state'
import { commandInvocation } from '@renderer/core/engine/tool-feedback'
import type { ProcessItem } from './process-sections'

export interface SandboxEscalationChainSegment {
  kind: 'escalation-chain'
  key: string
  blocked: ToolActivity
  retry: ToolActivity
  /** Process-only narration/thinking items that occurred between the blocked run and the elevated retry. */
  between: ProcessItem[]
  blockedCategory?: string
  escalationReason?: string
  commandSummary: string
}

interface ParsedCommandMeta {
  command: string
  normalizedCommand: string
  args: string[]
  unsandboxed: boolean
  escalationReason?: string
}

function normalizeExecutableName(command: string): string {
  const trimmed = command.trim().replace(/^["']|["']$/g, '')
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, '')
}

export function parseCommandToolMeta(tool: ToolActivity): ParsedCommandMeta | undefined {
  if (!isCommandTool(tool.name)) return undefined
  let parsed: Record<string, unknown> | undefined
  if (tool.args) {
    try {
      const value = JSON.parse(tool.args)
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>
      }
    } catch { /* ignore partial/unparsed streaming JSON */ }
  }
  const rawCommand =
    (typeof tool.commandJob?.command === 'string' && tool.commandJob.command) ||
    (typeof parsed?.command === 'string' && parsed.command) ||
    ''
  const rawArgs = Array.isArray(tool.commandJob?.args)
    ? tool.commandJob.args
    : Array.isArray(parsed?.args)
      ? parsed.args.filter((item): item is string => typeof item === 'string')
      : []
  const sbx = tool.commandJob?.sandbox
  const unsandboxed = Boolean(
    parsed?.unsandboxed === true ||
    (sbx && sbx.effectiveMode === 'none' && !sbx.enforced) ||
    tool.metadata?.unsandboxed === true
  )
  const escalationReason =
    (typeof parsed?.escalationReason === 'string' && parsed.escalationReason.trim()) ||
    undefined
  return {
    command: rawCommand,
    normalizedCommand: normalizeExecutableName(rawCommand),
    args: rawArgs,
    unsandboxed,
    escalationReason
  }
}

export function isSandboxBlockedCommandTool(tool: ToolActivity): boolean {
  if (!isCommandTool(tool.name)) return false
  if (tool.commandJob && isCommandJobSandboxBlocked(tool.commandJob)) return true
  return tool.metadata?.sandboxBlocked === true || typeof tool.metadata?.sandboxBlockedCategory === 'string'
}

export function isEscalatedCommandTool(tool: ToolActivity): boolean {
  const meta = parseCommandToolMeta(tool)
  return Boolean(meta?.unsandboxed && !isSandboxBlockedCommandTool(tool))
}

function sameArgs(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false
  }
  return true
}

export function canLinkSandboxEscalation(
  blocked: ToolActivity,
  retry: ToolActivity,
  hasUnrelatedToolBetween = false
): boolean {
  if (blocked.id === retry.id) return false
  if (!isSandboxBlockedCommandTool(blocked) || !isEscalatedCommandTool(retry)) return false
  const blockedMeta = parseCommandToolMeta(blocked)
  const retryMeta = parseCommandToolMeta(retry)
  if (!blockedMeta || !retryMeta) return false
  // Same executable is required so unrelated commands never get merged.
  if (blockedMeta.normalizedCommand && retryMeta.normalizedCommand &&
    blockedMeta.normalizedCommand !== retryMeta.normalizedCommand) {
    return false
  }
  if (blockedMeta.normalizedCommand && sameArgs(blockedMeta.args, retryMeta.args)) {
    return true
  }
  // Allow slight argument adjustment during an immediate unsandboxed retry when
  // an explicit escalationReason is present and no unrelated tool ran in between.
  return !hasUnrelatedToolBetween && Boolean(retryMeta.escalationReason)
}

function summarizeCommand(blocked: ToolActivity, retry: ToolActivity): string {
  const source = retry.commandJob ?? blocked.commandJob
  if (source) {
    return commandInvocation(JSON.stringify({ command: source.command, args: source.args })) ?? source.command
  }
  return commandInvocation(retry.args) ?? commandInvocation(blocked.args) ?? retry.name
}

type FlatEntry =
  | { kind: 'item'; item: ProcessItem }
  | { kind: 'single-tool'; key: string; tool: ToolActivity; sourceKind: 'tool' | 'tools' }

function flattenProcessItems(items: readonly ProcessItem[]): FlatEntry[] {
  const flat: FlatEntry[] = []
  for (const item of items) {
    if (item.kind === 'tools') {
      for (const tool of item.tools) {
        flat.push({ kind: 'single-tool', key: `tool:${tool.id}`, tool, sourceKind: 'tools' })
      }
    } else if (item.kind === 'tool') {
      flat.push({ kind: 'single-tool', key: item.key, tool: item.tool, sourceKind: 'tool' })
    } else {
      flat.push({ kind: 'item', item })
    }
  }
  return flat
}

/**
 * Link sandbox-blocked command executions with their subsequent unsandboxed
 * host retry into one expandable chain inside a ProcessSection.
 * Pure frontend projection: never mutates LLM prompts, tools, or history messages.
 */
export function linkSandboxEscalationChains(items: readonly ProcessItem[]): Array<ProcessItem | SandboxEscalationChainSegment> {
  const flat = flattenProcessItems(items)
  // Quick exit when there are no sandbox-blocked commands in this section.
  if (!flat.some(entry => entry.kind === 'single-tool' && isSandboxBlockedCommandTool(entry.tool))) {
    return [...items]
  }

  const matchedRanges = new Map<number, { end: number; segment: SandboxEscalationChainSegment }>()
  const consumed = new Set<number>()

  for (let i = 0; i < flat.length; i++) {
    if (consumed.has(i)) continue
    const start = flat[i]
    if (start.kind !== 'single-tool' || !isSandboxBlockedCommandTool(start.tool)) continue

    let hasUnrelatedTool = false
    for (let j = i + 1; j < flat.length; j++) {
      if (consumed.has(j)) continue
      const candidate = flat[j]
      if (candidate.kind === 'item') {
        // Follow-ups are turn boundaries and must not be swallowed inside a command retry chain.
        if (candidate.item.kind === 'followup') break
        continue
      }
      if (canLinkSandboxEscalation(start.tool, candidate.tool, hasUnrelatedTool)) {
        const between: ProcessItem[] = []
        for (let k = i + 1; k < j; k++) {
          const mid = flat[k]
          if (mid.kind === 'item') between.push(mid.item)
          else between.push(mid.sourceKind === 'tool'
            ? { kind: 'tool', key: mid.key, tool: mid.tool }
            : { kind: 'tools', key: mid.key, tools: [mid.tool] })
          consumed.add(k)
        }
        consumed.add(i)
        consumed.add(j)
        const retryMeta = parseCommandToolMeta(candidate.tool)
        const blockedCategory = start.tool.commandJob?.sandbox?.blockedCategory ??
          (typeof start.tool.metadata?.sandboxBlockedCategory === 'string' ? start.tool.metadata.sandboxBlockedCategory : undefined)
        matchedRanges.set(i, {
          end: j,
          segment: {
            kind: 'escalation-chain',
            key: `escalation:${start.tool.id}:${candidate.tool.id}`,
            blocked: start.tool,
            retry: candidate.tool,
            between,
            blockedCategory,
            escalationReason: retryMeta?.escalationReason,
            commandSummary: summarizeCommand(start.tool, candidate.tool)
          }
        })
        break
      }
      if (!isCommandTool(candidate.tool.name)) hasUnrelatedTool = true
    }
  }

  if (!matchedRanges.size) return [...items]

  const result: Array<ProcessItem | SandboxEscalationChainSegment> = []
  for (let i = 0; i < flat.length; i++) {
    const match = matchedRanges.get(i)
    if (match) {
      result.push(match.segment)
      i = match.end
      continue
    }
    if (consumed.has(i)) continue
    const entry = flat[i]
    if (entry.kind === 'item') {
      result.push(entry.item)
    } else if (entry.sourceKind === 'tool') {
      result.push({ kind: 'tool', key: entry.key, tool: entry.tool })
    } else {
      const previous = result.at(-1)
      if (previous?.kind === 'tools') previous.tools.push(entry.tool)
      else result.push({ kind: 'tools', key: entry.key, tools: [entry.tool] })
    }
  }
  return result
}

/** Pair elevated retry tool IDs back to their preceding sandbox-blocked tool for transcript export. */
export function pairEscalationRetryIds(tools: readonly ToolActivity[]): Map<string, ToolActivity> {
  const pairs = new Map<string, ToolActivity>()
  const usedBlocked = new Set<string>()
  for (let j = 0; j < tools.length; j++) {
    const retry = tools[j]
    if (!isEscalatedCommandTool(retry)) continue
    let hasUnrelated = false
    for (let i = j - 1; i >= 0; i--) {
      const candidate = tools[i]
      if (usedBlocked.has(candidate.id)) continue
      if (canLinkSandboxEscalation(candidate, retry, hasUnrelated)) {
        pairs.set(retry.id, candidate)
        usedBlocked.add(candidate.id)
        break
      }
      if (!isCommandTool(candidate.name)) hasUnrelated = true
    }
  }
  return pairs
}
