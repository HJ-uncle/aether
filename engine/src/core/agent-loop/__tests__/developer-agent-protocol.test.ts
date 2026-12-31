import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message, Tool } from '../../agent-context/types.js'
import type { LLMAdapter, LLMAdapterOptions } from '../../llm-adapter/types.js'
import { ToolRegistry } from '../../tool-registry/registry.js'
import { trustBuiltinTool } from '../../../security/tool-policy.js'
import { compactBuiltinToolDefinition } from '../../../tools/model-tool-definitions.js'
import { loadToolsTool } from '../../../tools/model-tool-loading.js'
import { BUILTIN_DEVELOPER_AGENT_ID } from '../../builtin-agents.js'
import { DEFAULT_MARKDOWN_ARTIFACT_RULE } from '../../artifact-format-prompt.js'
import { clearFoldedTurnContextCacheForTests, ReActStrategy } from '../react.js'

vi.mock('../../../storage/todo/index.js', () => ({
  TodoStore: class {
    async list() { return [] }
    async getPlan() { return { revision: 0, plan: [] } }
  },
}))
vi.mock('../../../storage/results/index.js', () => ({
  finalResults: {
    stalePaths: async () => [],
    prepare: async () => undefined,
    retainToolImages: async () => [],
  },
  TOOL_RESULT_IMAGE_ASSETS: '__aetherResultImageAssets',
}))

afterEach(() => {
  clearFoldedTurnContextCacheForTests()
  vi.restoreAllMocks()
})

function stubTool(name: string, output = 'ok'): Tool {
  return trustBuiltinTool({
    name,
    description: `${name} stub`,
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ success: true, output }),
  })
}

function createContext(opts: {
  sessionId: string
  agentId?: string
  parentSessionId?: string
  tools: ToolRegistry
}): { ctx: AgentContext; persisted: Message[] } {
  const persisted: Message[] = []
  let msgSeq = 0
  const ctx = {
    sessionId: opts.sessionId,
    tenantId: 'dev-protocol-test',
    rootRunId: `run-${opts.sessionId}`,
    turnId: `turn-${opts.sessionId}`,
    agentId: opts.agentId,
    parentSessionId: opts.parentSessionId,
    toolProfile: 'general',
    tokenBudget: 200_000,
    workspaceDir: '/dev-protocol-workspace',
    memoryScopes: [],
    tools: opts.tools,
    history: {
      append: vi.fn(async (message: Message) => {
        const id = message.id ?? `m-${++msgSeq}`
        persisted.push({ ...message, id })
        return id
      }),
      getHistory: async () => persisted.map(m => ({ ...m })),
      getFullHistory: async () => persisted.map(m => ({ ...m })),
      getRawTokenCount: async () => 0,
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as AgentContext
  return { ctx, persisted }
}

async function captureSingleTurnSystemPrompt(opts: {
  sessionId: string
  agentId?: string
  parentSessionId?: string
  toolNames: string[]
}): Promise<string> {
  const registry = new ToolRegistry()
  for (const name of opts.toolNames) registry.register(stubTool(name))
  const { ctx } = createContext({
    sessionId: opts.sessionId,
    agentId: opts.agentId,
    parentSessionId: opts.parentSessionId,
    tools: registry,
  })
  const captured: LLMAdapterOptions[] = []
  const llm: LLMAdapter = {
    model: 'scripted',
    provider: 'scripted',
    countTokens: () => 0,
    complete: vi.fn(),
    stream: async function* (_messages, options) {
      captured.push(options!)
      yield { done: false, content: '完成。' }
      yield { done: true }
    },
  }
  for await (const _chunk of new ReActStrategy(llm, { maxIterations: 3, systemPrompt: 'Base persona.' }).run('检查说明', ctx)) {
    // consume stream
  }
  expect(captured).toHaveLength(1)
  return captured[0].systemPrompt ?? ''
}

describe('Aether Code & unified shell execution protocol integration (TC-A1..A4)', () => {
  it('TC-A1: Aether Code keeps engineering voice (no Work communication principles) while sharing all unified shell rules', async () => {
    const tools = ['read_file', 'write_file', 'deliver_files']
    const devPrompt = await captureSingleTurnSystemPrompt({
      sessionId: 'tc-a1-dev',
      agentId: BUILTIN_DEVELOPER_AGENT_ID,
      toolNames: tools,
    })
    const workPrompt = await captureSingleTurnSystemPrompt({
      sessionId: 'tc-a1-work',
      agentId: undefined,
      toolNames: tools,
    })

    // Line 48 distinction: only default Aether Work injects WORK_COMMUNICATION_PRINCIPLES
    expect(devPrompt).not.toContain('## 沟通原则')
    expect(workPrompt).toContain('## 沟通原则')

    // Unified lines 52, 56, 57, and 71 apply identically to both Aether Code and Aether Work
    for (const prompt of [devPrompt, workPrompt]) {
      expect(prompt).toContain('/ → 工具包与插件 → Agent 管理')
      expect(prompt).toContain(DEFAULT_MARKDOWN_ARTIFACT_RULE)
      expect(prompt).toContain('```svg')
      expect(prompt).toContain('```html')
      expect(prompt).toContain('Aether renders deliverable cards only for registered generated images')
      expect(prompt).not.toContain('Code final prose')
    }
  })

  it('TC-A2: custom Agents and subagents do not inherit Work communication principles, while keeping unified shell rules', async () => {
    const tools = ['read_file', 'write_file', 'deliver_files']
    const customPrompt = await captureSingleTurnSystemPrompt({
      sessionId: 'tc-a2-custom',
      agentId: 'custom-analyst',
      toolNames: tools,
    })
    const subagentPrompt = await captureSingleTurnSystemPrompt({
      sessionId: 'tc-a2-child',
      agentId: undefined,
      parentSessionId: 'parent-session-1',
      toolNames: tools,
    })

    for (const prompt of [customPrompt, subagentPrompt]) {
      expect(prompt).not.toContain('## 沟通原则')
      expect(prompt).toContain('/ → 工具包与插件 → Agent 管理')
      expect(prompt).toContain(DEFAULT_MARKDOWN_ARTIFACT_RULE)
      expect(prompt).toContain('```svg')
      expect(prompt).toContain('Aether renders deliverable cards only for registered generated images')
    }
  })

  it('TC-A3: line 56 artifact-format rule stays gated by actual file/delivery tool availability on Aether Code', async () => {
    const readOnlyPrompt = await captureSingleTurnSystemPrompt({
      sessionId: 'tc-a3-readonly',
      agentId: BUILTIN_DEVELOPER_AGENT_ID,
      toolNames: ['read_file'],
    })
    const writeEnabledPrompt = await captureSingleTurnSystemPrompt({
      sessionId: 'tc-a3-write',
      agentId: BUILTIN_DEVELOPER_AGENT_ID,
      toolNames: ['read_file', 'write_file'],
    })

    expect(readOnlyPrompt).not.toContain(DEFAULT_MARKDOWN_ARTIFACT_RULE)
    expect(writeEnabledPrompt).toContain(DEFAULT_MARKDOWN_ARTIFACT_RULE)
  })

  it('TC-A4: Aether Code systemPrompt prefix stays byte-identical across deferred load_tools(deliver_files) iterations', async () => {
    const registry = new ToolRegistry()
    const readTool = stubTool('read_file', 'file-content')
    const writeTool = stubTool('write_file', 'written')
    const deliverTool = stubTool('deliver_files', 'delivered')
    registry.register(readTool, compactBuiltinToolDefinition(readTool))
    registry.register(writeTool, compactBuiltinToolDefinition(writeTool))
    registry.register(deliverTool, compactBuiltinToolDefinition(deliverTool))
    registry.register(trustBuiltinTool(loadToolsTool, 'readonly'), compactBuiltinToolDefinition(loadToolsTool))

    const { ctx } = createContext({
      sessionId: 'tc-a4-cache-prefix',
      agentId: BUILTIN_DEVELOPER_AGENT_ID,
      tools: registry,
    })

    const captured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    let step = 0
    const llm: LLMAdapter = {
      model: 'scripted',
      provider: 'scripted',
      countTokens: () => 0,
      complete: vi.fn(),
      stream: async function* (messages, options) {
        captured.push({ messages: structuredClone(messages), options: options! })
        step++
        if (step === 1) {
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-load-1', name: 'load_tools', args: '{"names":["deliver_files"]}' }] }
        } else {
          yield { done: false, content: '已加载并完成核对。' }
          yield { done: true }
        }
      },
    }

    for await (const _chunk of new ReActStrategy(llm, { maxIterations: 5, systemPrompt: 'Static dev persona.' }).run('导出报告', ctx)) {
      // consume stream
    }

    expect(captured).toHaveLength(2)
    expect(captured[0].options.tools?.some(t => t.name === 'deliver_files')).toBe(false)
    expect(captured[1].options.tools?.some(t => t.name === 'deliver_files')).toBe(true)
    // System prompt stays byte-identical even after load_tools exposes deliver_files,
    // preserving Prompt Cache prefix stability across iterations.
    expect(captured[1].options.systemPrompt).toBe(captured[0].options.systemPrompt)
    expect(captured[0].options.systemPrompt).not.toContain('## 沟通原则')
    expect(captured[0].options.systemPrompt).toContain('Aether renders deliverable cards only for registered generated images')
    expect(captured[1].messages.slice(0, captured[0].messages.length)).toEqual(captured[0].messages)
  })
})
