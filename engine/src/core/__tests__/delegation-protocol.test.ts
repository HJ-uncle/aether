import { describe, expect, it } from 'vitest'
import { buildExecutionProtocol } from '../execution-protocol.js'

const registry = (...names: string[]) => ({ list: () => names.map(name => ({
  name, description: name, parameters: { type: 'object' as const, properties: {} },
})) })

describe('early delegation guidance respects the executable scope', () => {
  it('distinguishes persistent configuration from task workers and guides Work toolkit selection', () => {
    const prompt = buildExecutionProtocol(registry('read_file', 'load_tools', 'subagent_start'))
    expect(prompt).toMatch(/agent_\*/)
    expect(prompt).toMatch(/subagent_\*/)
    expect(prompt).toMatch(/persistent|configuration/i)
    expect(prompt).toContain('/ → 工具包与插件 → Agent 管理')
    expect(prompt).toMatch(/unsupported/i)
    const nonWorkPrompt = buildExecutionProtocol(registry('read_file', 'write_file'), 'code', { isWorkAgent: false })
    expect(nonWorkPrompt).toContain('/ → 工具包与插件 → Agent 管理')
    expect(nonWorkPrompt).toContain('输出格式：')
    expect(nonWorkPrompt).toContain('```svg')
    expect(nonWorkPrompt).not.toContain('## 沟通原则')
    expect(buildExecutionProtocol(registry())).not.toContain('Agent 管理')
  })

  it.each([true, false])('routes manual plugin selection to the slash menu (isWorkAgent: %s)', isWorkAgent => {
    const prompt = buildExecutionProtocol(registry('plugin_deliver', 'load_tools'), 'general', { isWorkAgent })
    expect(prompt).toContain('/ → 工具包与插件 → 选择名称')
    expect(prompt).not.toContain('@ → 工具包')
    expect(prompt).toContain('已可调用的插件无需用户重选')
  })

  it.each(['general', 'code'] as const)('weighs independent work rather than forcing a split for %s', profile => {
    const prompt = buildExecutionProtocol(registry('read_file', 'load_tools', 'subagent_start', 'subagent_directory'), profile)
    expect(prompt).toMatch(/按收益.*委派|自主委派/)
    expect(prompt).toMatch(/research.*只读/)
    expect(prompt).toMatch(/executor/)
    expect(prompt).toMatch(/general/)
    expect(prompt).not.toMatch(/Delegate useful independent work early|30 行|.ae\/reports/)
    expect(prompt).toMatch(/独占文件|验收/)
    expect(prompt).toMatch(/复用/)
    expect(prompt).toMatch(/轮询/)
    expect(prompt).toMatch(/验证|采纳/)
  })

  it('does not tell a child with directory and messaging access to create or revive children', () => {
    const prompt = buildExecutionProtocol(registry('read_file', 'load_tools', 'subagent_directory', 'subagent_send', 'subagent_request_input'))
    expect(prompt).not.toContain('按收益自主委派')
    expect(prompt).not.toContain('按需用 subagent_directory')
    expect(prompt).not.toContain('新建内置角色')
    expect(prompt).not.toContain('subagent_start')
    expect(prompt).not.toContain('subagent_followup')
  })

  it('keeps followup-only scopes usable without suggesting new workers', () => {
    const prompt = buildExecutionProtocol(registry('subagent_directory', 'subagent_followup'))
    expect(prompt).not.toContain('按收益自主委派')
    expect(prompt).not.toContain('新建内置角色')
    expect(prompt).toContain('subagent_followup')
    expect(prompt).toMatch(/runId/)
    expect(prompt).toMatch(/验收|结果/)
  })

  it('supports synchronous delegation without advertising an unavailable directory', () => {
    const prompt = buildExecutionProtocol(registry('subagent'))
    expect(prompt).toContain('按收益自主委派')
    expect(prompt).not.toContain('subagent_directory')
    expect(prompt).not.toContain('subagent_start')
    expect(prompt).toMatch(/research.*只读/)
  })

  it('offers no delegation instructions to a tool-free finalization request', () => {
    const prompt = buildExecutionProtocol(registry())
    expect(prompt).not.toContain('按收益自主委派')
    expect(prompt).not.toMatch(/subagent|新建内置角色/)
    expect(prompt).toMatch(/保留已有修改|检查/)
    expect(prompt).toMatch(/Fix causes|retries/i)
  })

  it.each([true, false])('uses unified deliverable-card rules without claiming a cardless Code mode (isWorkAgent: %s)', isWorkAgent => {
    const prompt = buildExecutionProtocol(registry('deliver_files'), 'general', { isWorkAgent })
    expect(prompt).toContain('Aether renders deliverable cards only for registered generated images')
    expect(prompt).not.toContain('Code final prose')
  })
})
