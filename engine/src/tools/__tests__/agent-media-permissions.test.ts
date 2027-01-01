/** Exercise real delegated identities and registration. Never execute the media clients. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToolNotFoundError, type AgentContext, type Tool } from '../../core/agent-context/types.js'
import { recommendedAgentTools } from '../../core/agent-management.js'
import { BUILTIN_DEVELOPER_AGENT_ID, getBuiltinAgent, mainAgentToolkitTools } from '../../core/builtin-agents.js'
import { createDelegatedImageTool } from '../../core/image-generation/delegated-tool.js'
import {
  createDelegatedAudioMusicTool, createDelegatedAudioTranscriptionTool,
  createDelegatedAudioTtsTool, createDelegatedVideoTool, createMediaJobStatusTool,
} from '../../core/media-generation/delegated-tools.js'
import { trustBuiltinTool } from '../../security/tool-policy.js'
import { skillsRegistry } from '../../skills/index.js'
import { AGENT_MEDIA_TOOL_NAMES, isAgentMediaToolName } from '../agent-media-permissions.js'
import { createToolRegistry, type RegistryFactoryOptions } from '../registry-factory.js'
import { createSubagentToolRegistry } from '../subagent/subagent-tool.js'
import { AGENT_MANAGEMENT_TOOLS, MANAGEMENT_TOOL_NAMES } from '../toolkits.js'

vi.mock('../../storage/sqlite/db.js', () => ({ getDb: () => { throw new Error('No database discovery in permission tests') } }))
vi.mock('../../storage/mcp/mcp-config.js', () => ({ listServers: () => [] }))

const context = { tenantId: 'test', sessionId: 'test-media' } as AgentContext
const flags = {
  delegatedImageRequested: true, delegatedVideoRequested: true, delegatedAudioTtsRequested: true,
  delegatedAudioTranscriptionRequested: true, delegatedAudioMusicRequested: true,
}
function implementations(): Tool[] {
  const binding = { root: process.env.WORKSPACE_ROOT!, epoch: 'test' }
  const media = { modelRecordId: 'test', modelId: 'test', provider: 'fixture', baseUrl: 'https://fixture.invalid', apiKey: '' }
  return [
    createDelegatedImageTool('test', 'test', { model: 'test', baseUrl: media.baseUrl }, binding),
    createDelegatedVideoTool('test', 'test', media, binding),
    createDelegatedAudioTtsTool('test', 'test', media, binding),
    createDelegatedAudioTranscriptionTool('test', 'test', media, binding),
    createDelegatedAudioMusicTool('test', 'test', media, binding),
    createMediaJobStatusTool('test'),
  ]
}
async function prepare(options: RegistryFactoryOptions = {}) {
  const { registry } = await createToolRegistry({ allowedSkills: [], strictSkillBindings: true, allowedMcpServers: [], ...options })
  return registry
}
const names = (tools: readonly { name: string }[]) => tools.map(tool => tool.name).filter(isAgentMediaToolName)

beforeEach(() => {
  vi.stubEnv('OSM_MODE', 'balanced')
  vi.spyOn(skillsRegistry, 'getSkills').mockReturnValue([])
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('main Agent media permissions', () => {
  it('allows Code to mount the exact trusted implementations without selecting any toolkit', async () => {
    const code = await getBuiltinAgent(BUILTIN_DEVELOPER_AGENT_ID, 'test', recommendedAgentTools)
    const ceiling = code!.allowedTools
    const toolkit = mainAgentToolkitTools(code, 'general', [])
    expect(toolkit).toEqual([])
    expect(ceiling.filter(isAgentMediaToolName)).toEqual(AGENT_MEDIA_TOOL_NAMES)
    expect(AGENT_MEDIA_TOOL_NAMES.filter(name => MANAGEMENT_TOOL_NAMES.has(name))).toEqual([])
    const registry = await prepare({ ...flags, allowedTools: ceiling, toolkitAllowedTools: toolkit, agentMediaAllowedTools: ceiling })
    expect(names(registry.list())).toEqual([])
    expect(() => registry.loadForModel(['generate_image'])).toThrow(/unavailable/)
    await expect(registry.execute('generate_image', {}, context)).rejects.toBeInstanceOf(ToolNotFoundError)
    const delegates = implementations()
    expect(delegates.map(tool => tool.name)).toEqual(AGENT_MEDIA_TOOL_NAMES)
    for (const tool of delegates) registry.register(trustBuiltinTool(tool))
    expect(names(registry.listForRequest())).toEqual(AGENT_MEDIA_TOOL_NAMES)
    expect(registry.has('agent_create')).toBe(false)
    for (const name of AGENT_MEDIA_TOOL_NAMES) expect(registry.executionMode(name, {})).toBe('serial')
  })

  it('rejects forged or untrusted tools even when both ceilings and all model refs allow them', async () => {
    const registry = await prepare({ ...flags, allowedTools: [...AGENT_MEDIA_TOOL_NAMES], agentMediaAllowedTools: AGENT_MEDIA_TOOL_NAMES })
    for (const real of implementations()) {
      registry.register(real) // In the right WeakSet but not marked as a trusted builtin.
      for (const source of ['builtin', 'mcp', 'skill', 'plugin']) {
        registry.register(trustBuiltinTool({ ...real, source })) // Same name, schema and execute function, wrong identity.
      }
      expect(registry.has(real.name)).toBe(false)
    }
    expect(names(registry.listForRequest())).toEqual([])
  })

  it.each([
    { scenario: 'Agent disabled', options: { agentMediaAllowedTools: [], allowedTools: ['generate_image'] }, expected: [] },
    { scenario: 'request disabled', options: { agentMediaAllowedTools: AGENT_MEDIA_TOOL_NAMES, allowedTools: [] }, expected: [] },
    { scenario: 'legacy custom list', options: { agentMediaAllowedTools: ['read_file'], allowedTools: ['generate_video'] }, expected: [] },
    { scenario: 'partial intersection', options: { agentMediaAllowedTools: ['generate_image', 'generate_music'], allowedTools: ['generate_audio', 'generate_music'] }, expected: ['generate_music'] },
    { scenario: 'no Agent', options: { agentMediaAllowedTools: null, allowedTools: ['transcribe_audio'] }, expected: ['transcribe_audio'] },
    { scenario: 'no request override', options: { agentMediaAllowedTools: ['generate_audio'] }, expected: ['generate_audio'] },
    { scenario: 'legacy internal ceiling', options: { toolkitAllowedTools: [] }, expected: [] },
    { scenario: 'management only', options: { toolkits: ['agent-management'], toolkitAllowedTools: AGENT_MANAGEMENT_TOOLS, agentMediaAllowedTools: AGENT_MANAGEMENT_TOOLS }, expected: [] },
    { scenario: 'catalogue', options: { toolExposure: 'catalogue' as const }, expected: [] },
  ])('honors independent limits: $scenario', async ({ options, expected }) => {
    const registry = await prepare({ ...flags, ...options })
    for (const tool of implementations()) registry.register(trustBuiltinTool(tool))
    expect(names(registry.list())).toEqual(expected)
    expect(names(registry.listForRequest())).toEqual(expected)
  })

  it('requires the matching model request even with recommended permissions', async () => {
    const allowedTools = await recommendedAgentTools()
    const registry = await prepare({ allowedTools, agentMediaAllowedTools: allowedTools, delegatedVideoRequested: true })
    for (const tool of implementations()) registry.register(trustBuiltinTool(tool))
    expect(names(registry.listForRequest())).toEqual(['generate_video', 'media_job_status'])
    expect((await recommendedAgentTools('code')).filter(isAgentMediaToolName)).toEqual([])
  })

  it.each([true, false])('does not delegate mounted media to a child (readOnly=%s)', async readOnly => {
    const parent = await prepare(flags)
    for (const tool of implementations()) parent.register(trustBuiltinTool(tool))
    expect(names(parent.list())).toEqual(AGENT_MEDIA_TOOL_NAMES)
    const execute = vi.spyOn(parent, 'execute').mockRejectedValue(new Error('must not call the parent implementation'))
    const child = createSubagentToolRegistry(parent, readOnly)
    expect(child.has('read_file')).toBe(true)
    expect(names(child.list())).toEqual([])
    for (const name of AGENT_MEDIA_TOOL_NAMES) {
      expect(child.has(name)).toBe(false)
      await expect(child.execute(name, {}, context)).resolves.toMatchObject({ success: false, metadata: { code: 'TOOL_NOT_ALLOWED' } })
    }
    expect(execute).not.toHaveBeenCalled()
  })
})
