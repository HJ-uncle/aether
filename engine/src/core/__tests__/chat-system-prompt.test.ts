import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildChatSystemPrompts, PROJECT_INSTRUCTION_READ_GUIDANCE } from '../chat-system-prompt.js'
import { buildExecutionProtocol } from '../execution-protocol.js'
import { buildOfficeExecutionPrompt } from '../office-prompt.js'
import { TASK_PLAN_EXECUTION_PROMPT } from '../task-plan-prompt.js'
import { buildWorkspaceDownloadPrompt } from '../workspace-download-prompt.js'
import { buildRuntimeMemoryPolicy } from '../runtime-capabilities.js'
import { createToolRegistry } from '../../tools/registry-factory.js'
import { skillsRegistry } from '../../skills/index.js'
import { estimateTokens } from '../utils/tokens.js'

vi.mock('../../storage/mcp/mcp-config.js', () => ({ listServers: () => [] }))
beforeEach(() => {
  vi.stubEnv('OSM_MODE', 'balanced')
  vi.spyOn(skillsRegistry, 'getSkills').mockReturnValue([])
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('one-source system prompt assembly', () => {
  it('uses relative Markdown links or inline paths without hand-crafted download URLs', () => {
    const sessionId = '会话 &#+%()'
    const prompt = buildWorkspaceDownloadPrompt(sessionId, 'cards')
    expect(prompt).not.toContain('/api/v1/workspace/file/download')
    expect(prompt).not.toContain(sessionId)
    expect(prompt).toContain('deliver_files')
    expect(prompt).toMatch(/相对.*链接|relative.*link/i)
    expect(prompt).toMatch(/file:\/\//)
    expect(prompt).toMatch(/不重复|裸文件名|bare filename/i)
    expect(prompt).not.toMatch(/finance\/deliverables|v001|bound root company/)
  })

  it('preserves custom instructions and keeps changing rag/attachments/memory after the stable system/history prefix', () => {
    const base = 'User identity\r\n# Rules\nKeep my literal {{placeholder}} and RAG-looking text.'
    const rag = '\n\nRAG-looking text'
    const memory = '\nMemory context'
    const mediaTools = 'Static media tool guidance'
    const attachments = '\nAttached: 报告 & (1).xlsx\nVision policy'
    const parts = { base, rag, memory, modelName: 'model-name', download: 'Download contract',
      codegraph: 'Graph availability', mediaTools, attachments, mode: 'Code-specific rules', office: 'Office instructions' }
    const result = buildChatSystemPrompts(parts)
    expect(result.fullSystemPrompt).toBe(result.pureSystemPrompt)
    expect(result.fullSystemPrompt.startsWith(base)).toBe(true)
    for (const value of [base, mediaTools, parts.download, parts.mode, parts.codegraph]) {
      expect(result.fullSystemPrompt.split(value)).toHaveLength(2)
      expect(result.pureSystemPrompt.split(value)).toHaveLength(2)
    }
    expect(result.fullSystemPrompt.split(rag.trim())).toHaveLength(2)
    expect(result.pureSystemPrompt.split(rag.trim())).toHaveLength(2)
    expect(result.requestContext).toContain(rag.trim())
    for (const dynamic of [memory, attachments, parts.office]) {
      expect(result.fullSystemPrompt).not.toContain(dynamic.trim())
      expect(result.pureSystemPrompt).not.toContain(dynamic.trim())
      expect(result.requestContext).toContain(dynamic.trim())
    }
    const replacement = buildChatSystemPrompts({
      ...parts,
      rag: 'Different turn RAG chunk',
      attachments: 'Different turn attachment.pdf',
      memory: 'A later recalled memory',
      inlineMemories: '<fact>client reference</fact>',
      office: '',
    })
    expect(replacement.fullSystemPrompt).toBe(result.fullSystemPrompt)
    expect(replacement.pureSystemPrompt).toBe(result.pureSystemPrompt)
    expect(replacement.requestContext).toContain('Different turn RAG chunk')
    expect(replacement.requestContext).toContain('Different turn attachment.pdf')
    expect(replacement.requestContext).toContain('client reference')
    expect(replacement.requestContext).not.toContain(memory.trim())
    expect(replacement.requestContext).not.toContain(parts.office.trim())
    expect(estimateTokens(result.requestContext)).toBeGreaterThanOrEqual(estimateTokens(rag) - 1)
  })

  it('tightens AE.md/AGENTS.md reading rules and shortens closed-memory guidance', () => {
    const guide = PROJECT_INSTRUCTION_READ_GUIDANCE
    expect(guide).toMatch(/盲猜|guess/i)
    expect(guide).toMatch(/重复读|already/i)
    expect(guide).toMatch(/跨仓库|子目录|confirm/i)
    const closed = buildChatSystemPrompts({ base: '', rag: '', memory: '', memoryScopes: [], modelName: 'test', download: '' })
      .fullSystemPrompt
    expect(closed).toMatch(/记忆.*关闭|memory.*off/i)
    expect(closed).toContain(PROJECT_INSTRUCTION_READ_GUIDANCE)
    expect(closed).not.toContain('Memory references in runtime context are historical data')
    const enabled = buildChatSystemPrompts({ base: '', rag: '', memory: '', memoryScopes: ['session'], modelName: 'test', download: '' })
      .fullSystemPrompt
    expect(enabled).toContain('Memory references in runtime context are historical data')
    expect(enabled).not.toMatch(/长期记忆当前关闭/)
  })

  it('does not insert absent conditional data or duplicate native planning guidance', () => {
    const result = buildChatSystemPrompts({ base: '', rag: '', memory: '', modelName: 'test', download: '',
      mode: TASK_PLAN_EXECUTION_PROMPT })
    expect(result.fullSystemPrompt).toBe(result.pureSystemPrompt)
    expect(result.requestContext).toBe('')
    expect(result.fullSystemPrompt.split(TASK_PLAN_EXECUTION_PROMPT)).toHaveLength(2)
    expect(result.fullSystemPrompt).not.toMatch(/undefined|null|SUBAGENT_DISPATCH_PROMPT/)
  })

  it.each([buildExecutionProtocol])('keeps cross-tool constraints without advertising unavailable APIs', build => {
    const result = build({ list: () => [] }, 'general')
    expect(result).toMatch(/中文/)
    expect(result).toMatch(/直接推进|行动|推进/)
    expect(result).toMatch(/保留.*修改|preserve/i)
    expect(result).toMatch(/Fix causes|不要.*重复|根因/i)
    expect(result).not.toMatch(/browser_tabs|subagent_start|office_document|deliver_files|ask_user/)
  })

  it.each([buildOfficeExecutionPrompt])('keeps mutually exclusive Office branches and capability gates', build => {
    const registry = (...names: string[]) => ({ has: (name: string) => names.includes(name) })
    expect(build('general', registry(), [])).toBe('')
    const read = build('general', registry('office_inspect'), [])
    expect(read).toContain('office_inspect({path})')
    expect(read).toContain('target=notes')
    expect(read).not.toContain('office_document')
    const write = build('general', registry('office_document', 'get_skill'), [{ name: 'aether-office', enabled: true } as any])
    expect(write).toContain('aether-office')
    expect(write).not.toContain('office_environment')
    expect(write).toContain('WPS/COM/LibreOffice')
    expect(write).toMatch(/不再求导出确认|no extra export approval/)
    expect(build('code', registry('office_document'), [])).toBe('')
  })

  it('keeps all four memory states mutually exclusive and default writes session-scoped', () => {
    const policies = [[], ['session'], ['global'], ['session', 'global']].map(buildRuntimeMemoryPolicy)
    expect(new Set(policies).size).toBe(4)
    expect(policies[0]).toContain('Long-term memory is off')
    expect(policies[1]).toContain('Never claim cross-session')
    expect(policies[2]).toContain('new writes use global')
    expect(policies[3]).toContain('default to session only, never auto-promote globally')
  })

  it('keeps real calls and inter-agent/Office contracts after explicitly loading authorized definitions', async () => {
    const { registry } = await createToolRegistry({ toolProfile: 'general', allowedMcpServers: [], memoryScopes: ['session'] })
    const catalogue = registry.listForModel?.() ?? registry.list()
    const catalogueNames = catalogue.map(tool => tool.name).filter(name => name !== 'load_tools')
    expect(new Set(catalogueNames).size).toBe(catalogueNames.length)
    expect(catalogueNames.length).toBeGreaterThanOrEqual(60)
    expect(catalogueNames).toEqual(expect.arrayContaining(['read_file', 'write_file', 'edit_file', 'execute_cmd', 'cron_create', 'office_document', 'deliver_files']))
    expect(catalogue.filter(tool => tool.name === 'workbench_render')).toHaveLength(1)
    const initial = registry.listForRequest?.() ?? catalogue
    expect(initial.some(tool => tool.name === 'load_tools')).toBe(true)
    expect(initial.some(tool => tool.name === 'office_document')).toBe(false)
    expect(initial.some(tool => tool.name === 'cron_create')).toBe(false)
    registry.loadForModel!(catalogue.map(tool => tool.name))
    const definitions = registry.listForRequest!()
    const byName = (name: string) => {
      const value = definitions.find(tool => tool.name === name)
      if (!value) throw new Error('Missing registered tool: ' + name)
      return value
    }
    expect(definitions.slice(0, initial.length).map(tool => tool.name)).toEqual(initial.map(tool => tool.name))
    expect([...definitions.map(tool => tool.name)].sort()).toEqual([...catalogue.map(tool => tool.name)].sort())
    const office = byName('office_document')
    const version = office.parameters.properties!.expectedHash
    expect(version.pattern).toBe('^(missing|sha256:[a-f0-9]{64})$')
    expect(version.description).toMatch(/create/)
    expect(version.description).toMatch(/missing/)
    expect(version.description).toMatch(/最新|latest|recent/)
    expect(office.description).toContain('append_sheets')
    expect(office.description).toContain('recalculate')
    expect(office.description).toMatch(/硬编码|hardcod|never fake results with constants/i)
    expect(office.description).toMatch(/Word\/PPT/)
    const request = byName('subagent_request_input').description
    expect(request).toMatch(/主代理|parent/i)
    expect(request).toMatch(/暂停|pause/i)
    expect(request).toMatch(/获答|answer/i)
    expect(request).toMatch(/同一child|same child/i)
    expect(request).toMatch(/权限|permission|author/i)
    const followup = byName('subagent_followup').description
    expect(followup).toContain('childSessionId')
    expect(followup).toMatch(/started\/queued|queued\/started/)
    const click = byName('browser_click').description
    expect(click).toContain('operationPerformed=false')
    expect(click).toContain('unknown')
    expect(click).toContain('navigationId')
    const delivery = byName('deliver_files').description
    for (const identity of ['childSessionId', 'runId', 'artifactId', 'toolCallId', 'imageIndex']) expect(delivery).toContain(identity)
    const common = buildExecutionProtocol({ list: () => definitions }, 'general')
    const collaborationContracts = {
      reuse: [/委派/, /复用/, /轮询/],
      assignment: [/research/, /executor/, /general/, /验收/],
      followup: [/subagent_followup/, /runId/],
      result: [/采纳|verify/i, /candidates|候选/i],
    }
    for (const [contract, patterns] of Object.entries(collaborationContracts)) {
      for (const pattern of patterns) expect(common, `${contract} retains: ${pattern}`).toMatch(pattern)
    }
    const assembled = buildChatSystemPrompts({ base: '', rag: '', memory: '', modelName: 'test',
      download: buildWorkspaceDownloadPrompt('example'), office: buildOfficeExecutionPrompt('general', registry, []) })
    const system = assembled.fullSystemPrompt + assembled.requestContext + common + TASK_PLAN_EXECUTION_PROMPT
    // This local estimate includes complete Office/collaboration rules after
    // explicitly loading all authorized definitions. It is neither provider
    // input total nor the first request; actual receipts separately check the
    // user's <10K first-request target. This fixed ceiling does not alter
    // runtime budgets and must not grow merely to accommodate repeated guidance.
    expect(estimateTokens(system)).toBeLessThan(5200)
  })
})
