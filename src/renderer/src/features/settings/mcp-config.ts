import { t } from '@renderer/core/i18n'

export type McpTransport = 'stdio' | 'http' | 'streamableHttp' | 'sse'

export interface McpServer {
  id: string
  name: string
  description: string
  enabled: boolean
  transportType: McpTransport
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  disabledTools?: string[]
  /** Blank uses engine defaults; zero removes the server request deadline. */
  timeoutMs?: number
  scope?: 'project' | 'global'
}

export interface McpTool {
  name: string
  description?: string
}

export interface McpDraft {
  id: string
  name: string
  description: string
  transportType: McpTransport
  command: string
  args: string
  env: string
  url: string
  headers: string
  scope: 'project' | 'global'
  timeoutMs: string
}

export function mcpDraft(server?: McpServer): McpDraft {
  return {
    id: server?.id ?? '', name: server?.name ?? '', description: server?.description ?? '',
    transportType: server?.transportType ?? 'stdio', command: server?.command ?? '',
    args: JSON.stringify(server?.args ?? []), env: JSON.stringify(server?.env ?? {}, null, 2),
    url: server?.url ?? '', headers: JSON.stringify(server?.headers ?? {}, null, 2), scope: server?.scope ?? 'project', timeoutMs: server?.timeoutMs === undefined ? '' : String(server.timeoutMs)
  }
}

function stringRecord(value: string, label: string): Record<string, string> {
  let parsed: unknown
  try { parsed = JSON.parse(value.trim() || '{}') } catch { throw new Error(t('settings.mcp.config.error.jsonObject', { label })) }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.values(parsed).some(item => typeof item !== 'string')) {
    throw new Error(t('settings.mcp.config.error.stringRecord', { label }))
  }
  return parsed as Record<string, string>
}

export function parseMcpTimeout(value: string): number | undefined {
  const raw = value.trim()
  if (!raw) return undefined
  if (!/^\d+$/.test(raw)) throw new Error(t('settings.mcp.config.error.timeoutFormat'))
  const timeout = Number(raw)
  if (!Number.isInteger(timeout) || timeout > 2147483647) throw new Error(t('settings.mcp.config.error.timeoutRange'))
  return timeout
}

export function mcpPayload(draft: McpDraft): Omit<McpServer, 'enabled'> {
  const id = draft.id.trim()
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error(t('settings.mcp.config.error.idFormat'))
  if (!draft.name.trim()) throw new Error(t('settings.mcp.config.error.nameRequired'))
  const timeoutMs = parseMcpTimeout(draft.timeoutMs)
  const common = { id, name: draft.name.trim(), description: draft.description.trim(), transportType: draft.transportType, scope: draft.scope, ...(timeoutMs === undefined ? {} : { timeoutMs }) }
  if (draft.transportType === 'stdio') {
    if (!draft.command.trim()) throw new Error(t('settings.mcp.config.error.commandRequired'))
    let args: unknown
    try { args = JSON.parse(draft.args.trim() || '[]') } catch { throw new Error(t('settings.mcp.config.error.argsJsonExample')) }
    if (!Array.isArray(args) || args.some(item => typeof item !== 'string')) throw new Error(t('settings.mcp.config.error.argsStringArray'))
    return { ...common, command: draft.command.trim(), args, env: stringRecord(draft.env, t('settings.mcp.config.field.env')) }
  }
  let url: URL
  try { url = new URL(draft.url.trim()) } catch { throw new Error(t('settings.mcp.config.error.urlInvalid')) }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error(t('settings.mcp.config.error.urlProtocol'))
  return { ...common, url: url.href, headers: stringRecord(draft.headers, t('settings.mcp.config.field.headers')) }
}

export function mcpDefinitionName(serverId: string, toolName: string): string {
  const prefix = `mcp_${serverId}_`
  return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName
}
