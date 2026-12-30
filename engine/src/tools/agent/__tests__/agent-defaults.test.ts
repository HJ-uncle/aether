/** Real catalogue + factory + defaults; external discovery and database access are isolated. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentManagementService, recommendedAgentTools } from '../../../core/agent-management.js'
import { createToolRegistry } from '../../registry-factory.js'
import { skillsRegistry } from '../../../skills/index.js'
import { isDefaultTool } from '../../tool-exposure.js'
import { AGENT_MEDIA_TOOL_NAMES } from '../../agent-media-permissions.js'
import type { AgentManagementStore } from '../../../core/agent-management.js'
import { BUILTIN_DEVELOPER_AGENT_ID, BUILTIN_DEVELOPER_AGENT_NAME } from '../../../core/builtin-agents.js'

vi.mock('../../../storage/sqlite/db.js', () => ({ getDb: () => { throw new Error('Defaults must not open a database') } }))
vi.mock('../../../storage/mcp/mcp-config.js', () => ({ listServers: () => [] }))

beforeEach(() => {
  vi.stubEnv('OSM_MODE', 'balanced')
  vi.spyOn(skillsRegistry, 'getSkills').mockReturnValue([])
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('recommended Agent permissions from the real registry', () => {
  it('recommends media permissions separately from the executable defaults', async () => {
    const defaults = await recommendedAgentTools()
    expect(defaults).toEqual(expect.arrayContaining(['read_file', 'write_file', 'edit_file', 'execute_cmd', 'grep', 'office_document', 'codegraph']))
    expect(defaults).not.toEqual(expect.arrayContaining(['agent_create']))
    expect(defaults.every(name => isDefaultTool(name) && name !== 'plan_update' && name !== 'load_tools')).toBe(true)
    const catalogue = await createToolRegistry({ toolProfile: 'general', toolExposure: 'catalogue',
      allowedMcpServers: [], allowedSkills: [], strictSkillBindings: true })
    const executable = catalogue.registry.list().map(tool => tool.name)
      .filter(name => isDefaultTool(name) && name !== 'plan_update' && name !== 'load_tools')
    expect(defaults).toEqual([...executable, ...AGENT_MEDIA_TOOL_NAMES])
    expect(executable.filter(name => AGENT_MEDIA_TOOL_NAMES.includes(name))).toEqual([])
    const execution = await createToolRegistry({ allowedTools: defaults, allowedMcpServers: [], allowedSkills: [], strictSkillBindings: true })
    expect(execution.registry.list().map(tool => tool.name).filter(name => name !== 'plan_update' && name !== 'load_tools')).toEqual(executable)
    expect(execution.registry.has('agent_do_delete')).toBe(false)
  })

  it('persists the real defaults when omitted while preserving explicit []', async () => {
    const store = { list: vi.fn(async () => []), create: vi.fn(async (tenantId, input) => ({ ...input, tenantId, id: 'synthetic', createdAt: 1, updatedAt: 1 })) } as unknown as AgentManagementStore
    const service = new AgentManagementService(store)
    const created = await service.create('test', { name: 'Default fixture' })
    expect(created.allowedTools).toEqual(await recommendedAgentTools())
    expect(created.allowedTools).toContain('write_file')
    expect(created.allowedTools).toEqual(expect.arrayContaining([...AGENT_MEDIA_TOOL_NAMES]))
    const limited = await service.create('test', { name: 'Explicit fixture', allowedTools: ['read_file'] })
    expect(limited.allowedTools).toEqual(['read_file'])
    const disabled = await service.create('test', { name: 'Empty fixture', allowedTools: [] })
    expect(disabled.allowedTools).toEqual([])
  })

  it('offers a stable read-only developer Agent without creating a stored profile', async () => {
    const store = { list: vi.fn(async () => []), create: vi.fn() } as unknown as AgentManagementStore
    const service = new AgentManagementService(store)
    const listed = await service.list('test')
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ id: BUILTIN_DEVELOPER_AGENT_ID, name: BUILTIN_DEVELOPER_AGENT_NAME,
      readOnly: true, builtIn: true, allowedTools: await recommendedAgentTools(), skills: [], mcpServers: [], knowledgeBases: [] })
    expect((await service.get('other', BUILTIN_DEVELOPER_AGENT_ID)).id).toBe(BUILTIN_DEVELOPER_AGENT_ID)
    await expect(service.update('test', BUILTIN_DEVELOPER_AGENT_ID, { description: 'Override' })).rejects.toThrow('只读')
    await expect(service.delete('test', BUILTIN_DEVELOPER_AGENT_ID)).rejects.toThrow('只读')
    expect(store.create).not.toHaveBeenCalled()
  })

  it('uses the current OSM policy when resolving a new default profile', async () => {
    vi.stubEnv('OSM_MODE', 'off')
    const defaults = await recommendedAgentTools()
    expect(defaults).toContain('read_file')
    expect(defaults).toContain('write_file')
    expect(defaults).not.toContain('execute_cmd')
    expect(defaults).not.toContain('agent_create')
  })
})
