/**
 * UI-only tool labels. Keep protocol identifiers intact for requests, policies and exports' arguments.
 * This module has no renderer state so chat, approvals, settings and text exports share one mapping.
 */
import { t } from '../i18n'
// Persisted history may still use the engine's pre-profile aliases (run_command, smart_read).
const KNOWN_TOOLS: ReadonlySet<string> = new Set([
  'load_tools',
  'read_file',
  'write_file',
  'generate_image',
  'generate_video',
  'media_job_status',
  'generate_audio',
  'generate_music',
  'transcribe_audio',
  'office_document',
  'office_inspect',
  'office_environment',
  'deliver_files',
  'edit_file',
  'list_files',
  'delete_file',
  'create_dir',
  'grep',
  'glob',
  'execute_cmd',
  'command_output',
  'cancel_command',
  'http_request',
  'web_fetch',
  'todo_list',
  'todo_create',
  'todo_update',
  'todo_delete',
  'plan_update',
  'ask_user',
  'subagent',
  'subagent_start',
  'subagent_directory',
  'subagent_followup',
  'subagent_request_input',
  'subagent_read_result',
  'report_artifacts',
  'subagent_send',
  'subagent_wait',
  'subagent_cancel',
  'subagent_participants',
  'subagent_inbox',
  'collaborator_dispatch',
  'code_diagnose',
  'codegraph',
  'agent_list',
  'agent_get',
  'agent_create',
  'agent_do_create',
  'agent_update',
  'agent_do_update',
  'agent_delete',
  'agent_do_delete',
  'mcp_server_list',
  'mcp_server_get',
  'mcp_server_create',
  'mcp_server_update',
  'mcp_server_set_enabled',
  'mcp_server_delete',
  'mcp_server_test',
  'plugin_list',
  'plugin_get',
  'plugin_get_template',
  'plugin_import_preview',
  'plugin_create',
  'plugin_update',
  'plugin_publish',
  'plugin_set_enabled',
  'plugin_delete',
  'plugin_test',
  'plugin_import_install',
  'cron_create',
  'cron_list',
  'cron_preview',
  'cron_update',
  'cron_delete',
  'task_list',
  'task_cancel',
  'task_status',
  'list_skills',
  'get_skill',
  'run_skill_script',
  'skill_create',
  'skill_update',
  'skill_set_enabled',
  'skill_delete',
  'knowledge_create',
  'knowledge_update',
  'knowledge_delete',
  'knowledge_import',
  'knowledge_document_update',
  'knowledge_document_delete',
  'workbench_context',
  'workbench_open',
  'workbench_render',
  'search_history',
  'remember',
  'recall',
  'list_memories',
  'forget',
  'link_memories',
  'browser_tabs',
  'browser_open',
  'browser_navigate',
  'browser_snapshot',
  'browser_screenshot',
  'browser_click',
  'browser_fill',
  'browser_scroll',
  'browser_press_key',
  'browser_wait',
  'browser_console',
  'browser_network',
  'browser_network_request',
  'browser_set_viewport',
  'browser_close',
  'run_command',
  'smart_read'
])

function knownLabel(name: string): string | undefined {
  return KNOWN_TOOLS.has(name) ? t(`core.tool.${name}`) : undefined
}

/** Unknown/custom names remain recognizable instead of guessing their meaning. */
export function toolDisplayName(name: string): string {
  if (!name) return t('core.tool.unnamed')
  const label = knownLabel(name)
  if (label) return label
  const namespaced = /^mcp__([^]+?)__([^]+)$/.exec(name)
  if (namespaced) {
    const operation = knownLabel(namespaced[2])
    if (operation) return t('core.tool.mcpOperation', { operation, server: namespaced[1] })
  }
  return name
}

/** Only explicit server identity makes single-underscore MCP names unambiguous. */
export function mcpToolDisplayName(serverId: string, name: string): string {
  const prefix = `mcp_${serverId}_`
  const definitionName = name.startsWith(prefix) ? name.slice(prefix.length) : name
  return toolDisplayName(definitionName)
}
