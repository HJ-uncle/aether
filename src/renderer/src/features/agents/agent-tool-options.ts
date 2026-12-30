import { canonicalAgentToolName, visibleAgentToolCatalogue } from '@renderer/core/engine/agent-catalogue'
import { isTaskPlanControl } from '@renderer/core/engine/task-plan'
import { toolDisplayName } from '@renderer/core/engine/tool-labels'
import { t } from '@renderer/core/i18n'
import { AGENT_MEDIA_TOOL_NAMES } from './agent-tool-groups'

export interface AgentToolEntry {
  name: string
  displayName?: string
  description?: string
  source?: string
  defaultEnabled?: boolean
  permissionOnly?: boolean
}

const TOOL_SUMMARY_KEYS = new Set([
  'read_file', 'write_file', 'edit_file', 'list_files', 'search_files', 'run_command', 'exec_command'
])

export function agentToolChoices(entries: readonly AgentToolEntry[]) {
  // Filter reserved identities before de-duplication: an extension must not shadow a permission.
  const choices = entries.filter((item) =>
    typeof item.name === 'string' && item.name.trim() === item.name && !isTaskPlanControl(item.name) &&
    (!AGENT_MEDIA_TOOL_NAMES.includes(item.name) || (item.source === 'builtin' && item.permissionOnly === true))
  )
  return visibleAgentToolCatalogue(choices).map((item) => {
    const media = AGENT_MEDIA_TOOL_NAMES.includes(item.name)
    const defaultEnabled = media ? item.defaultEnabled === true : item.defaultEnabled
    return {
      id: item.name,
      label: media ? toolDisplayName(item.name) : item.displayName || toolDisplayName(item.name),
      description: media ? t(`settings.agentMedia.${item.name}`) : item.description,
      summary: TOOL_SUMMARY_KEYS.has(item.name) ? t(`agents.toolSummary.${item.name}`) : undefined,
      source: item.source,
      category: `${item.name.startsWith('mcp_') ? t('agents.tools.sourceMcp') : item.source === 'skill' ? t('agents.tools.sourceSkill') : t('agents.tools.sourceBuiltin')}${defaultEnabled === false ? t('agents.tools.onDemandSuffix') : ''}`,
      defaultEnabled
    }
  })
}

export function defaultAgentTools(options: readonly { id: string; defaultEnabled?: boolean }[]): string[] {
  // Match recommendedAgentTools even on older catalogues that omit defaultEnabled for the loader.
  return options.filter((option) => option.id !== 'load_tools' && option.defaultEnabled !== false).map((option) => option.id)
}

/** Opening an existing Agent must not merge in new recommendations or drop unavailable tools. */
export function savedAgentTools(names: readonly string[]): string[] {
  return [...new Set(names.map(canonicalAgentToolName))].filter((name) => !isTaskPlanControl(name))
}
