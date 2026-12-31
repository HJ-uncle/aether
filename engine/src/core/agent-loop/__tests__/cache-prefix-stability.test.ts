import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message, Tool } from '../../agent-context/types.js'
import type { LLMAdapter, LLMAdapterOptions } from '../../llm-adapter/types.js'
import { ToolRegistry } from '../../tool-registry/registry.js'
import { trustBuiltinTool } from '../../../security/tool-policy.js'
import { compactBuiltinToolDefinition } from '../../../tools/model-tool-definitions.js'
import { loadToolsTool } from '../../../tools/model-tool-loading.js'
import { projectOwnedSubagent } from '../../subagent/projection.js'
import { getSubagentRunner, type OwnedSubagentSummary } from '../../subagent/runner.js'
import { ChildResultReview } from '../child-result-review.js'
import { CLEARED_TOOL_RESULT } from '../../utils/tool-evidence.js'
import * as codegraphPrompt from '../../codegraph-prompt.js'
import { buildSkillsSystemPrompt, compareExternalSkills, type ExternalSkill } from '../../../skills/external-loader.js'
import { registerMCPTools } from '../../../tools/mcp/loader.js'
import { TodoStore } from '../../../storage/todo/index.js'

const mockExecutionOwner = {} as any
vi.mock('../../collaboration/execution-owner.js', async importOriginal => {
  const orig = await importOriginal<typeof import('../../collaboration/execution-owner.js')>()
  return {
    ...orig,
    assertOwnedDispatch: (owner: unknown) => (owner === mockExecutionOwner ? undefined : orig.assertOwnedDispatch(owner as any)),
    serviceForOwner: (owner: unknown) => (owner === mockExecutionOwner
      ? {
        db: { execute: async () => ({ rows: [], rowsAffected: 1 }) },
        producerForExecution: () => ({}),
        collaboration: {
          executionBinding: () => ({
            kind: 'root',
            tenantId: 'prefix-stability',
            sessionId: 'session-subagent-cache',
            rootSessionId: 'session-subagent-cache',
            rootRunId: 'run-root-sub-1',
            turnId: 'turn-sub-1',
          }),
          store: { assertProducer: vi.fn(), executionInvocations: vi.fn(async () => []) },
        },
      }
      : orig.serviceForOwner(owner as any)),
  }
})
import { clearFoldedTurnContextCacheForTests, ReActStrategy } from '../react.js'
import { workspaceManager } from '../../../workspace/index.js'
import { clearSecurityMode, setSecurityMode } from '../../../security/policy-engine.js'

const mockPlanState: { current?: () => Promise<{ revision: number; plan: Array<{ id: string; step: string; status: string }> }> } = {}
vi.mock('../../../storage/todo/index.js', () => ({
  TodoStore: class {
    async list() { return [] }
    async getPlan() {
      return mockPlanState.current ? mockPlanState.current() : { revision: 0, plan: [] }
    }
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
  mockPlanState.current = undefined
  clearFoldedTurnContextCacheForTests()
  clearSecurityMode('prefix-stability', 'session-fold-context')
  clearSecurityMode('prefix-stability', 'session-plan-cache')
  clearSecurityMode('prefix-stability', 'session-load-tools')
  clearSecurityMode('prefix-stability', 'session-subagent-cache')
  clearSecurityMode('prefix-stability', 'session-compaction-reanchor')
  clearSecurityMode('prefix-stability', 'session-codegraph-stats')
  clearSecurityMode('prefix-stability', 'session-readonly-notice')
  clearSecurityMode('prefix-stability', 'session-continuation-cache')
  clearSecurityMode('prefix-stability', 'session-report-hint-cache')
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('Main Agent cache prefix stability (Plan 1)', () => {
  it('keeps systemPrompt byte-identical when load_tools dynamically loads deferred tools', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    const persisted: Message[] = []
    const requests: Array<{ systemPrompt?: string; requestContext?: string; toolNames: string[] }> = []
    const registry = new ToolRegistry()
    const readTool: Tool = trustBuiltinTool({
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: 'file content' }),
    }, 'readonly')
    const officeTool: Tool = trustBuiltinTool({
      name: 'office_document',
      description: 'Edit Office files.',
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: 'office ok' }),
    }, 'serial')
    registry.register(readTool, compactBuiltinToolDefinition(readTool))
    registry.register(officeTool, compactBuiltinToolDefinition(officeTool))
    registry.register(trustBuiltinTool(loadToolsTool, 'readonly'), compactBuiltinToolDefinition(loadToolsTool))

    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-load-tools',
      rootRunId: 'run-1',
      turnId: 'turn-1',
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: '/prefix-test',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `msg-${persisted.length + 1}`
          persisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => persisted.map(m => ({ ...m })),
        getFullHistory: async () => persisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

    let step = 0
    const llm: LLMAdapter = {
      model: 'scripted',
      provider: 'scripted',
      countTokens: () => 0,
      complete: vi.fn(),
      stream: async function* (_history, options?: LLMAdapterOptions) {
        step++
        requests.push({
          systemPrompt: options?.systemPrompt,
          requestContext: options?.requestContext,
          toolNames: (options?.tools ?? []).map(t => t.name),
        })
        if (step === 1) {
          yield { done: true, toolCalls: [{ index: 0, id: 'call-load', name: 'load_tools', args: JSON.stringify({ names: ['office_document'] }) }] }
        } else {
          yield { done: true, content: 'Done.' }
        }
      },
    }

    for await (const _frame of new ReActStrategy(llm, { maxIterations: 4 }).run('Inspect and edit.', ctx)) { /* consume */ }

    expect(requests).toHaveLength(2)
    expect(requests[0].toolNames).not.toContain('office_document')
    expect(requests[1].toolNames.slice(0, requests[0].toolNames.length)).toEqual(requests[0].toolNames)
    expect(requests[1].toolNames.at(-1)).toBe('office_document')
    expect(requests[1].systemPrompt).toBe(requests[0].systemPrompt)
    // Deferred tool loading must not trigger a persistent trailing runtime-context message
    // (offered schemas already travel in `tools` and the `load_tools` receipt).
    expect(requests[0].requestContext).toBeUndefined()
    expect(requests[1].requestContext).toBeUndefined()
  })

  it('steps microCompactToolResults through [10, 4, 2] until reaching headroom target', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    const hugeBlock = 'x'.repeat(32_000)
    const persisted: Message[] = [
      { id: 'u-0', role: 'user', content: 'Run audit' },
      { id: 'a-1', role: 'assistant', content: '', toolCall: { id: 'tc-1', name: 'read_file', args: { path: 'a.ts' } } },
      { id: 't-1', role: 'tool', toolCallId: 'tc-1', toolName: 'read_file', content: hugeBlock },
      { id: 'a-2', role: 'assistant', content: '', toolCall: { id: 'tc-2', name: 'read_file', args: { path: 'b.ts' } } },
      { id: 't-2', role: 'tool', toolCallId: 'tc-2', toolName: 'read_file', content: hugeBlock },
    ]
    const seenKeepRecent: number[] = []
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: 'ok' }),
    }, 'readonly'))

    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-micro-compact',
      rootRunId: 'run-2',
      turnId: 'turn-2',
      toolProfile: 'general',
      tokenBudget: 16_000,
      modelCaps: { contextWindow: 16_000 },
      workspaceDir: '/prefix-test',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => { persisted.push(message); return message.id ?? 'saved' }),
        getHistory: async () => [...persisted],
        getFullHistory: async () => [...persisted],
        microCompactToolResults: vi.fn(async (_c: AgentContext, opts?: { keepRecent?: number }) => {
          const keepRecent = opts?.keepRecent ?? 10
          seenKeepRecent.push(keepRecent)
          if (keepRecent === 10) return { cleared: 0, freedTokens: 0 }
          if (keepRecent === 4) {
            persisted[2] = { ...persisted[2], content: '[cleared]' }
            persisted[4] = { ...persisted[4], content: '[cleared]' }
            return { cleared: 2, freedTokens: 14_000 }
          }
          return { cleared: 0, freedTokens: 0 }
        }),
        compress: vi.fn(async () => ({ preTokens: 0, postTokens: 0 })),
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

    const llm: LLMAdapter = {
      model: 'scripted',
      provider: 'scripted',
      countTokens: () => 0,
      complete: vi.fn(),
      stream: async function* () {
        yield { done: true, content: 'Summary.' }
      },
    }

    for await (const _frame of new ReActStrategy(llm, { maxIterations: 2 }).run('Continue.', ctx)) { /* consume */ }

    expect(seenKeepRecent).toEqual([10, 4])
    expect(ctx.history.compress).not.toHaveBeenCalled()
  })

  it('stamps subagent result projection with monotonic createdAt instead of older finishedAt', async () => {
    const past = Date.now() - 60_000
    const before = Date.now()
    let appendedMessage: Message | undefined
    const history = {
      appendIfActiveToolCallAnchor: vi.fn(async (msg: Message) => {
        appendedMessage = msg
        return { messageId: msg.id!, disposition: 'appended' as const }
      }),
    }
    const store = {
      ownedParentProjection: vi.fn(async () => ({ acknowledged: false })),
      getRunView: vi.fn(async () => ({
        runId: 'sub-1',
        parentSessionId: 'parent-1',
        parentConversationId: 'conv-1',
        parentMessageId: 'msg-1',
        parentToolCallId: 'tc-1',
        parentToolName: 'subagent_start',
        childSessionId: 'child-1',
        tenantId: 'tenant-1',
        agentName: 'researcher',
        task: 'Inspect module',
        status: 'succeeded',
        summary: 'Done',
        createdAt: past - 10_000,
        updatedAt: past,
        finishedAt: past,
      })),
      ackOwnedProjection: vi.fn(async () => {}),
    }
    const disposition = await projectOwnedSubagent(history as any, store as any, 'tenant-1', 'sub-1', 1)
    expect(disposition).toBe('appended')
    expect(appendedMessage?.createdAt).toBeGreaterThanOrEqual(before)
  })

  it('folds turn-start runtime context into projected user message, omits unchanged trailing requestContext across tool steps and keeps cross-turn prefix byte-identical', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T08:00:00Z'))
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    const roots = vi.spyOn(workspaceManager, 'getPaths').mockReturnValue(['/stable-project'])
    setSecurityMode('prefix-stability', 'session-fold-context', 'standard')

    const persisted: Message[] = []
    const captured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      execute: async () => {
        // Only clock advances by 20s; semantic state is unchanged -> no trailing requestContext needed.
        vi.setSystemTime(new Date('2026-12-10T08:00:20Z'))
        return { success: true, output: 'file content' }
      },
    }, 'readonly'))

    let msgSeq = 0
    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-fold-context',
      rootRunId: 'run-fold-1',
      turnId: 'turn-fold-1',
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: '/stable-project',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `msg-${++msgSeq}`
          persisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => persisted.map(m => ({ ...m })),
        getFullHistory: async () => persisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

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
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-1', name: 'read_file', args: '{"path":"a.ts"}' }] }
        } else if (step === 2) {
          yield { done: true, content: 'Turn 1 done.' }
        } else if (step === 3) {
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-2', name: 'read_file', args: '{"path":"b.ts"}' }] }
        } else {
          yield { done: true, content: 'Turn 2 done.' }
        }
      },
    }

    // Turn 1: two steps (tool call + answer)
    for await (const _frame of new ReActStrategy(llm, { maxIterations: 4, systemPrompt: 'Static system.' }).run('Inspect a.ts', ctx)) { /* consume */ }

    expect(captured).toHaveLength(2)
    expect(captured[0].options.requestContext).toBeUndefined()
    expect(captured[1].options.requestContext).toBeUndefined()
    expect(String(captured[0].messages[0].content)).toContain('[Turn runtime context]')
    expect(String(captured[0].messages[0].content)).toContain('Inspect a.ts')
    expect(captured[1].messages.slice(0, captured[0].messages.length)).toEqual(captured[0].messages)
    // Persisted history stays clean (no folded runtime context)
    expect(JSON.stringify(persisted)).not.toContain('[Turn runtime context]')

    // Turn 2: advance time and trigger a mid-turn workspace change on step 3 -> step 4
    vi.setSystemTime(new Date('2026-12-10T08:05:00Z'))
    const origExecute = registry.execute.bind(registry)
    vi.spyOn(registry, 'execute').mockImplementationOnce(async (...args) => {
      roots.mockReturnValue(['/changed-project'])
      return origExecute(...args)
    })
    for await (const _frame of new ReActStrategy(llm, { maxIterations: 4, systemPrompt: 'Static system.' }).run('Inspect b.ts', ctx)) { /* consume */ }

    expect(captured).toHaveLength(4)
    // Turn 2 replays Turn 1's exact folded user message so Turn 2's prefix matches Turn 1's messages byte-for-byte
    expect(captured[2].messages.slice(0, captured[1].messages.length)).toEqual(captured[1].messages)
    expect(captured[2].options.requestContext).toBeUndefined()
    // Mid-turn workspace change emits trailing requestContext delta without mutating earlier projected user messages
    expect(captured[3].options.requestContext).toContain('/changed-project')
    expect(captured[3].messages.slice(0, captured[2].messages.length)).toEqual(captured[2].messages)
    expect(JSON.stringify(persisted)).not.toContain('[Turn runtime context]')
  })

  it('omits trailing plan requestContext when latest plan_update receipt is intact, and restores it after compaction or external revision', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    vi.spyOn(workspaceManager, 'getPaths').mockReturnValue(['/plan-project'])
    setSecurityMode('prefix-stability', 'session-plan-cache', 'safe')

    let savedPlan: { revision: number; plan: Array<{ id: string; step: string; status: string }> } = { revision: 0, plan: [] }
    mockPlanState.current = async () => savedPlan

    const persisted: Message[] = []
    const captured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'plan_update',
      description: 'Update session plan.',
      parameters: { type: 'object' },
      execute: async () => {
        savedPlan = {
          revision: 1,
          plan: [{ id: 'step-1', step: 'Verify cache stability', status: 'in_progress' }],
        }
        return {
          success: true,
          output: JSON.stringify(savedPlan),
          metadata: { internalControl: 'plan', planRevision: savedPlan.revision },
        }
      },
    }, 'readonly'))
    registry.register(trustBuiltinTool({
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object' },
      execute: async (args: any) => {
        if (args?.mode === 'clear-plan-receipt') {
          // Simulate microCompactToolResults replacing an older plan_update tool receipt body with placeholder
          for (const m of persisted) {
            if (m.role === 'tool' && m.metadata?.internalControl === 'plan') {
              m.content = '[Old tool result cleared to save context]'
            }
          }
        } else if (args?.mode === 'external-plan-update') {
          savedPlan = {
            revision: 2,
            plan: [{ id: 'step-1', step: 'Verify cache stability', status: 'in_progress' }, { id: 'step-2', step: 'External step', status: 'pending' }],
          }
        }
        return { success: true, output: 'ok' }
      },
    }, 'readonly'))

    let msgSeq = 0
    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-plan-cache',
      rootRunId: 'run-plan-1',
      turnId: 'turn-plan-1',
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: '/plan-project',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `msg-${++msgSeq}`
          persisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => persisted.map(m => ({ ...m })),
        getFullHistory: async () => persisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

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
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-plan', name: 'plan_update', args: '{}' }] }
        } else if (step === 2) {
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-read-1', name: 'read_file', args: '{}' }] }
        } else if (step === 3) {
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-read-2', name: 'read_file', args: '{"mode":"clear-plan-receipt"}' }] }
        } else if (step === 4) {
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-read-3', name: 'read_file', args: '{"mode":"external-plan-update"}' }] }
        } else {
          yield { done: true, content: 'All checked.' }
        }
      },
    }

    for await (const _frame of new ReActStrategy(llm, { maxIterations: 8, systemPrompt: 'Static system.' }).run('Track and verify.', ctx)) { /* consume */ }

    expect(captured).toHaveLength(5)
    // Step 1: initial request (no plan yet) -> no trailing requestContext
    expect(captured[0].options.requestContext).toBeUndefined()
    // Step 2 & Step 3: plan_update created rev 1 and its intact receipt is in model history -> no trailing requestContext
    expect(captured[1].options.requestContext).toBeUndefined()
    expect(captured[2].options.requestContext).toBeUndefined()
    expect(captured[1].messages.slice(0, captured[0].messages.length)).toEqual(captured[0].messages)
    expect(captured[2].messages.slice(0, captured[1].messages.length)).toEqual(captured[1].messages)
    // Step 4: plan_update receipt was cleared by microCompact -> automatically re-injects rev 1 plan in requestContext
    expect(captured[3].options.requestContext).toContain('Verify cache stability')
    expect(captured[3].options.requestContext).toContain('"revision":1')
    // Step 5: external update bumped revision to 2 -> automatically re-injects rev 2 plan in requestContext
    expect(captured[4].options.requestContext).toContain('External step')
    expect(captured[4].options.requestContext).toContain('"revision":2')
  })

  it('omits trailing delegation requestContext when owned subagent receipts are intact, and re-emits on missing terminal or cleared receipts', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    vi.spyOn(workspaceManager, 'getPaths').mockReturnValue(['/subagent-project'])
    setSecurityMode('prefix-stability', 'session-subagent-cache', 'safe')

    let ownedRuns: OwnedSubagentSummary[] = []
    vi.spyOn(getSubagentRunner(), 'ownedRunSummaries').mockImplementation(() => ownedRuns)
    vi.spyOn(ChildResultReview.prototype, 'prepare').mockImplementation(async (_ctx, msgs) => msgs)

    const persisted: Message[] = []
    const captured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'subagent_start',
      description: 'Start async subagent.',
      parameters: { type: 'object' },
      execute: async () => {
        ownedRuns = [{
          runId: 'run-sub-1',
          childSessionId: 'child-session-1',
          description: 'Research engine SSE',
          state: 'running',
        }]
        return {
          success: true,
          output: JSON.stringify({ state: 'admitted', runId: 'run-sub-1', childSessionId: 'child-session-1' }),
          metadata: { subagentAdmission: { runId: 'run-sub-1', childSessionId: 'child-session-1' } },
        }
      },
    }, 'readonly'))
    registry.register(trustBuiltinTool({
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object' },
      execute: async (args: any) => {
        if (args?.mode === 'mark-completed-no-notif') {
          ownedRuns = [{ ...ownedRuns[0], state: 'completed', status: 'succeeded' }]
        } else if (args?.mode === 'append-terminal-notif') {
          persisted.push({
            id: 'subagent-result:run-sub-1',
            role: 'assistant',
            content: '[子代理最终结果] runId=run-sub-1 succeeded.',
            metadata: { subagentNotification: { runId: 'run-sub-1' } },
          })
        } else if (args?.mode === 'clear-start-receipt') {
          for (const m of persisted) {
            if (m.role === 'tool' && m.toolName === 'subagent_start') m.content = CLEARED_TOOL_RESULT
          }
        }
        return { success: true, output: 'ok' }
      },
    }, 'readonly'))

    let msgSeq = 0
    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-subagent-cache',
      rootRunId: 'run-root-sub-1',
      turnId: 'turn-sub-1',
      executionOwner: mockExecutionOwner,
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: '/subagent-project',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `msg-${++msgSeq}`
          persisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => persisted.map(m => ({ ...m })),
        getFullHistory: async () => persisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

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
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-sub', name: 'subagent_start', args: '{}' }] }
        } else if (step === 2) {
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-r1', name: 'read_file', args: '{}' }] }
        } else if (step === 3) {
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-r2', name: 'read_file', args: '{"mode":"mark-completed-no-notif"}' }] }
        } else if (step === 4) {
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-r3', name: 'read_file', args: '{"mode":"append-terminal-notif"}' }] }
        } else if (step === 5) {
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-r4', name: 'read_file', args: '{"mode":"clear-start-receipt"}' }] }
        } else {
          yield { done: true, content: 'Done.' }
        }
      },
    }

    const frames: string[] = []
    for await (const frame of new ReActStrategy(llm, { maxIterations: 20, systemPrompt: 'Static system.' }).run('Delegate and inspect.', ctx)) {
      frames.push(frame)
    }

    expect(captured, frames.join(' | ')).toHaveLength(6)
    // Step 1: before subagent_start -> no trailing requestContext
    expect(captured[0].options.requestContext).toBeUndefined()
    // Step 2 & Step 3: running subagent is visible via intact subagent_start receipt -> no trailing requestContext
    expect(captured[1].options.requestContext).toBeUndefined()
    expect(captured[2].options.requestContext).toBeUndefined()
    expect(captured[2].messages.slice(0, captured[1].messages.length)).toEqual(captured[1].messages)
    // Step 4: subagent completed without terminal notification in history yet -> emits delegation delta
    expect(captured[3].options.requestContext).toContain('run-sub-1')
    expect(captured[3].options.requestContext).toContain('"state":"completed"')
    // Step 5: terminal notification landed in history -> trailing requestContext clears again
    expect(captured[4].options.requestContext).toBeUndefined()
    // Step 6: subagent_start receipt cleared by microCompact -> re-emits delegation summary so childSessionId isn't lost
    expect(captured[5].options.requestContext).toContain('child-session-1')
  })

  it('re-anchors foldedTurnBaseline onto the compacted retained user message after mid-turn compaction', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    vi.spyOn(workspaceManager, 'getPaths').mockReturnValue(['/compact-project'])
    setSecurityMode('prefix-stability', 'session-compaction-reanchor', 'safe')

    let persisted: Message[] = []
    const captured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object' },
      execute: async (args: any) => {
        if (args?.mode === 'compact-now') {
          const origUser = persisted.find(m => m.role === 'user')!
          persisted = [
            {
              id: 'compact-summary-1',
              role: 'system',
              content: 'Compacted summary of earlier exploration.',
              metadata: {
                isCompactSummary: true,
                retainedContext: {
                  version: 1,
                  userMessages: [{ id: origUser.id!, content: String(origUser.content), truncated: false }],
                  confirmations: [],
                },
              },
            },
            ...persisted.filter(m => m.id !== origUser.id),
          ]
        }
        return { success: true, output: 'read ok' }
      },
    }, 'readonly'))

    let msgSeq = 0
    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-compaction-reanchor',
      rootRunId: 'run-compact-1',
      turnId: 'turn-compact-1',
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: '/compact-project',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `msg-${++msgSeq}`
          persisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => persisted.map(m => ({ ...m })),
        getFullHistory: async () => persisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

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
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-c1', name: 'read_file', args: '{"mode":"compact-now"}' }] }
        } else if (step === 2) {
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-c2', name: 'read_file', args: '{}' }] }
        } else {
          yield { done: true, content: 'Compaction verified.' }
        }
      },
    }

    for await (const _frame of new ReActStrategy(llm, { maxIterations: 6, systemPrompt: 'Static system.' }).run('Long task with compaction.', ctx)) { /* consume */ }

    expect(captured).toHaveLength(3)
    // Step 1: folded into original user message, no trailing requestContext
    expect(captured[0].options.requestContext).toBeUndefined()
    expect(String(captured[0].messages[0].content)).toContain('[Turn runtime context]')
    // Step 2: after mid-turn compaction, re-anchored onto retained-user:<id> instead of falling back to trailing requestContext
    expect(captured[1].options.requestContext).toBeUndefined()
    const retainedAnchorStep2 = captured[1].messages.find(m => m.id?.startsWith('retained-user:'))
    expect(retainedAnchorStep2).toBeDefined()
    expect(String(retainedAnchorStep2!.content)).toContain('[Turn runtime context]')
    expect(String(retainedAnchorStep2!.content)).toContain('/compact-project')
    // Step 3: post-compaction history stays strictly append-only with no trailing requestContext
    expect(captured[2].options.requestContext).toBeUndefined()
    expect(captured[2].messages.slice(0, captured[1].messages.length)).toEqual(captured[1].messages)
    // Persisted history stays clean
    expect(JSON.stringify(persisted)).not.toContain('[Turn runtime context]')
  })

  it('ignores volatile codegraph stats/stale changes mid-turn while still syncing workspace root switches', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    vi.spyOn(workspaceManager, 'getPaths').mockReturnValue(['D:\\dev\\aether'])
    setSecurityMode('prefix-stability', 'session-codegraph-stats', 'safe')

    let cgReply = '# 代码图索引（codegraph）\n- "D:\\\\dev\\\\aether"（状态: complete，3343 文件 / 60649 符号 / 296253 关系）\n单索引工作区可直接省略 path 参数；多工作区查询时传对应绝对 path。'
    vi.spyOn(codegraphPrompt, 'prepareCodegraphRequestContext').mockImplementation(async () => cgReply)

    const persisted: Message[] = []
    const captured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'codegraph',
      description: 'Query codegraph.',
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: 'ok' }),
    }, 'readonly'))
    registry.register(trustBuiltinTool({
      name: 'edit_file',
      description: 'Edit file.',
      parameters: { type: 'object' },
      execute: async (args: any) => {
        if (args?.phase === 'stale-and-counts') {
          cgReply = '# 代码图索引（codegraph）\n- "D:\\\\dev\\\\aether"（状态: complete/已过期，3344 文件 / 60655 符号 / 296270 关系）\n单索引工作区可直接省略 path 参数；多工作区查询时传对应绝对 path。'
        } else if (args?.phase === 'fallback-stats') {
          cgReply = '# 代码图索引（codegraph）\n- "D:\\\\dev\\\\aether"（检测到索引，可调用查询；存在不证明最新或完整）\n单索引工作区可直接省略 path 参数；多工作区查询时传对应绝对 path。'
        } else if (args?.phase === 'switch-root') {
          cgReply = '# 代码图索引（codegraph）\n- "D:\\\\dev\\\\other"（状态: complete，10 文件 / 50 符号 / 80 关系）\n单索引工作区可直接省略 path 参数；多工作区查询时传对应绝对 path。'
        }
        return { success: true, output: 'edited' }
      },
    }, 'serial'))

    let msgSeq = 0
    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-codegraph-stats',
      rootRunId: 'run-cg-1',
      turnId: 'turn-cg-1',
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: 'D:\\dev\\aether',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `msg-${++msgSeq}`
          persisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => persisted.map(m => ({ ...m })),
        getFullHistory: async () => persisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

    let step = 0
    const llm: LLMAdapter = {
      model: 'scripted',
      provider: 'scripted',
      countTokens: () => 0,
      complete: vi.fn(),
      stream: async function* (messages, options) {
        captured.push({ messages: structuredClone(messages), options: options! })
        step++
        if (step === 1) yield { done: true, toolCalls: [{ index: 0, id: 'cg-1', name: 'edit_file', args: '{"phase":"stale-and-counts"}' }] }
        else if (step === 2) yield { done: true, toolCalls: [{ index: 0, id: 'cg-2', name: 'edit_file', args: '{"phase":"fallback-stats"}' }] }
        else if (step === 3) yield { done: true, toolCalls: [{ index: 0, id: 'cg-3', name: 'edit_file', args: '{"phase":"switch-root"}' }] }
        else yield { done: true, content: 'Done.' }
      },
    }

    for await (const _frame of new ReActStrategy(llm, { maxIterations: 10, systemPrompt: 'Static system.' }).run('Edit and verify.', ctx)) { /* consume */ }

    expect(captured).toHaveLength(4)
    expect(captured[0].options.requestContext).toBeUndefined()
    // Step 2: stale flag & node/edge counts changed -> NO trailing codegraph tail
    expect(captured[1].options.requestContext).toBeUndefined()
    // Step 3: transient read-failure fallback parenthetical -> NO trailing codegraph tail
    expect(captured[2].options.requestContext).toBeUndefined()
    expect(captured[2].messages.slice(0, captured[1].messages.length)).toEqual(captured[1].messages)
    // Step 4: actual root path switched -> DOES emit updated codegraph hint
    expect(captured[3].options.requestContext).toContain('other')
  })

  it('emits readonlyHistoryNotice only once per newly collapsed pair instead of pinning every later step', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    vi.spyOn(workspaceManager, 'getPaths').mockReturnValue(['/readonly-notice'])
    setSecurityMode('prefix-stability', 'session-readonly-notice', 'safe')

    const persisted: Message[] = []
    const captured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object' },
      execute: async (args: any) => ({ success: true, output: `content-of-${args?.path}` }),
    }, 'readonly'))

    let msgSeq = 0
    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-readonly-notice',
      rootRunId: 'run-ro-1',
      turnId: 'turn-ro-1',
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: '/readonly-notice',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `msg-${++msgSeq}`
          persisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => persisted.map(m => ({ ...m })),
        getFullHistory: async () => persisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

    let step = 0
    const llm: LLMAdapter = {
      model: 'scripted',
      provider: 'scripted',
      countTokens: () => 0,
      complete: vi.fn(),
      stream: async function* (messages, options) {
        captured.push({ messages: structuredClone(messages), options: options! })
        step++
        if (step === 1) yield { done: true, toolCalls: [{ index: 0, id: 'r1', name: 'read_file', args: '{"path":"a.ts"}' }] }
        else if (step === 2) yield { done: true, toolCalls: [{ index: 0, id: 'r2', name: 'read_file', args: '{"path":"a.ts"}' }] } // duplicate -> collapsedPairs becomes 1
        else if (step === 3) yield { done: true, toolCalls: [{ index: 0, id: 'r3', name: 'read_file', args: '{"path":"b.ts"}' }] } // fresh read -> collapsedPairs stays 1
        else if (step === 4) yield { done: true, toolCalls: [{ index: 0, id: 'r4', name: 'read_file', args: '{"path":"c.ts"}' }] } // fresh read -> collapsedPairs stays 1
        else yield { done: true, content: 'Done.' }
      },
    }

    for await (const _frame of new ReActStrategy(llm, { maxIterations: 15, systemPrompt: 'Static system.' }).run('Inspect files.', ctx)) { /* consume */ }

    expect(captured).toHaveLength(5)
    expect(captured[0].options.requestContext).toBeUndefined()
    expect(captured[1].options.requestContext).toBeUndefined()
    // Step 3: first time collapsedPairs === 1 -> emits notice once
    expect(captured[2].options.requestContext).toContain('Request context bookkeeping: 1')
    // Step 4 & Step 5: no new collapsed pairs -> trailing notice clears so cache rolls forward
    expect(captured[3].options.requestContext).toBeUndefined()
    expect(captured[4].options.requestContext).toBeUndefined()
    expect(captured[4].messages.slice(0, captured[3].messages.length)).toEqual(captured[3].messages)
  })

  it('delivers EXECUTION_CONTINUATION_PROMPT only on the first resumed request and anchors folded turn context for subsequent steps', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    vi.spyOn(workspaceManager, 'getPaths').mockReturnValue(['/continuation-project'])
    setSecurityMode('prefix-stability', 'session-continuation-cache', 'safe')

    const persisted: Message[] = [
      { id: 'orig-user-1', role: 'user', content: 'Original long task before interruption.' },
      { id: 'orig-asst-1', role: 'assistant', content: 'Partial progress before pause.' },
    ]
    const captured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object' },
      execute: async (args: any) => ({ success: true, output: `read:${args?.path}` }),
    }, 'readonly'))

    let msgSeq = 0
    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-continuation-cache',
      rootRunId: 'run-cont-2',
      turnId: 'turn-cont-1',
      userMessageId: 'orig-user-1',
      executionContinuation: { kind: 'root', previousAttemptId: 'attempt-1', attemptId: 'attempt-2' },
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: '/continuation-project',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `msg-${++msgSeq}`
          persisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => persisted.map(m => ({ ...m })),
        getFullHistory: async () => persisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

    let step = 0
    const llm: LLMAdapter = {
      model: 'scripted',
      provider: 'scripted',
      countTokens: () => 0,
      complete: vi.fn(),
      stream: async function* (messages, options) {
        captured.push({ messages: structuredClone(messages), options: options! })
        step++
        if (step === 1) yield { done: true, toolCalls: [{ index: 0, id: 'c1', name: 'read_file', args: '{"path":"a.ts"}' }] }
        else if (step === 2) yield { done: true, toolCalls: [{ index: 0, id: 'c2', name: 'read_file', args: '{"path":"b.ts"}' }] }
        else yield { done: true, content: 'Resumed and finished.' }
      },
    }

    for await (const _frame of new ReActStrategy(llm, { maxIterations: 15, systemPrompt: 'Static system.' }).run(null, ctx)) { /* consume */ }

    expect(captured).toHaveLength(3)
    // Step 1: preserves retained prior history untouched while delivering runtime context + EXECUTION_CONTINUATION_PROMPT once
    expect(captured[0].messages.map(m => ({ id: m.id, role: m.role, content: m.content }))).toEqual([
      { id: 'orig-user-1', role: 'user', content: 'Original long task before interruption.' },
      { id: 'orig-asst-1', role: 'assistant', content: 'Partial progress before pause.' },
    ])
    expect(captured[0].options.requestContext).toContain('explicitly resumed this same task')
    expect(captured[0].options.requestContext).toContain('/continuation-project')
    // Step 2 & Step 3: no repeated trailing requestContext and strictly append-only prefix
    expect(captured[1].options.requestContext).toBeUndefined()
    expect(captured[2].options.requestContext).toBeUndefined()
    expect(captured[1].messages.slice(0, captured[0].messages.length)).toEqual(captured[0].messages)
    expect(captured[2].messages.slice(0, captured[1].messages.length)).toEqual(captured[1].messages)
    expect(JSON.stringify(persisted)).not.toContain('[Turn runtime context]')
  })

  it('sorts skills deterministically by (order, name) regardless of input/directory order', () => {
    const mk = (name: string, order = 999): ExternalSkill => ({
      id: name,
      name,
      description: `Desc for ${name}`,
      skillMdPath: `/skills/${name}/SKILL.md`,
      order,
      enabled: true,
    })
    const a = [mk('zeta'), mk('alpha'), mk('Beta'), mk('first', 10)]
    const b = [mk('Beta'), mk('first', 10), mk('zeta'), mk('alpha')]
    expect([...a].sort(compareExternalSkills).map(s => s.name)).toEqual(['first', 'alpha', 'Beta', 'zeta'])
    expect(buildSkillsSystemPrompt(a)).toBe(buildSkillsSystemPrompt(b))
  })

  it('binds concurrent MCP servers and their tools in deterministic server.id and tool.name order despite latency jitter', async () => {
    const makeFakeEntry = (serverId: string, delayMs: number, toolNames: string[]) => ({
      client: {
        listTools: async () => {
          await new Promise(resolve => setTimeout(resolve, delayMs))
          return toolNames.map(name => ({ name, description: `${serverId}:${name}`, inputSchema: { type: 'object' } }))
        },
        createToolAdapters: (defs: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>) =>
          defs.map(def => ({
            name: `mcp_${serverId}_${def.name}`,
            description: def.description ?? def.name,
            parameters: def.inputSchema ?? { type: 'object' },
            source: 'mcp' as const,
            execute: async () => ({ success: true, output: 'ok' }),
          })),
      },
    })

    const runOnce = async (delayA: number, delayB: number, reverseOrder: boolean) => {
      const registry = new ToolRegistry()
      const entries = new Map<string, any>([
        ['srv-alpha', makeFakeEntry('srv-alpha', delayA, ['z_tool', 'a_tool'])],
        ['srv-beta', makeFakeEntry('srv-beta', delayB, ['y_tool', 'b_tool'])],
      ])
      const fakePool = {
        acquire: async (opts: any) => entries.get(opts.config.id),
        bindRegistry: (entry: any, opts: any, defs: any[] = []) => {
          const adapters = entry.client.createToolAdapters(defs)
          for (const tool of adapters) opts.registry.register(tool)
          return adapters.map((t: any) => t.name)
        },
      }
      const inline = [
        { id: 'srv-beta', name: 'Beta', transportType: 'http' as const, url: 'https://beta.example', toolLoading: 'eager' as const },
        { id: 'srv-alpha', name: 'Alpha', transportType: 'http' as const, url: 'https://alpha.example', toolLoading: 'eager' as const },
      ]
      const names = await registerMCPTools(
        registry,
        undefined,
        reverseOrder ? [...inline].reverse() : inline,
        { tenantId: 'prefix-stability', sessionId: 'session-mcp-order' },
        undefined,
        undefined,
        ['srv-alpha', 'srv-beta'],
        { pool: fakePool as any },
      )
      return { names, registeredOrder: registry.list().map(t => t.name) }
    }

    // Run 1: srv-beta responds much faster than srv-alpha, input order [beta, alpha]
    const r1 = await runOnce(40, 5, false)
    // Run 2: srv-alpha responds much faster than srv-beta, input order [alpha, beta]
    const r2 = await runOnce(5, 40, true)

    const expected = ['mcp_srv-alpha_a_tool', 'mcp_srv-alpha_z_tool', 'mcp_srv-beta_b_tool', 'mcp_srv-beta_y_tool']
    expect(r1.registeredOrder).toEqual(expected)
    expect(r2.registeredOrder).toEqual(expected)
    expect(r1.names).toEqual(expected)
    expect(r2.names).toEqual(expected)
  })

  it('delivers coordinator.reportHint only once after an intermediate progress report so subsequent readonly steps stay cache-stable', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    vi.spyOn(workspaceManager, 'getPaths').mockReturnValue(['/report-hint-project'])
    setSecurityMode('prefix-stability', 'session-report-hint-cache', 'safe')

    const persisted: Message[] = []
    const captured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object' },
      execute: async (args: any) => ({ success: true, output: `file:${args?.path}` }),
    }, 'readonly'))

    let msgSeq = 0
    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-report-hint-cache',
      rootRunId: 'run-rh-1',
      turnId: 'turn-rh-1',
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: '/report-hint-project',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `msg-${++msgSeq}`
          persisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => persisted.map(m => ({ ...m })),
        getFullHistory: async () => persisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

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
          // Model emits intermediate progress prose alongside its first readonly tool call
          yield { done: true, content: '我先查一下项目里的相关实现。', toolCalls: [{ index: 0, id: 'rh-1', name: 'read_file', args: '{"path":"a.ts"}' }] }
        } else if (step === 2) {
          yield { done: true, toolCalls: [{ index: 0, id: 'rh-2', name: 'read_file', args: '{"path":"b.ts"}' }] }
        } else if (step === 3) {
          yield { done: true, toolCalls: [{ index: 0, id: 'rh-3', name: 'read_file', args: '{"path":"c.ts"}' }] }
        } else if (step === 4) {
          // Even if the model tries to emit duplicate prose again, holdReport suppresses it without re-pinning reportHint
          yield { done: true, content: '重复中间汇报应被静默抑制。', toolCalls: [{ index: 0, id: 'rh-4', name: 'read_file', args: '{"path":"d.ts"}' }] }
        } else if (step === 5) {
          yield { done: true, toolCalls: [{ index: 0, id: 'rh-5', name: 'read_file', args: '{"path":"e.ts"}' }] }
        } else {
          yield { done: true, content: '排查完成，这是最终结论。' }
        }
      },
    }

    let streamedText = ''
    for await (const frame of new ReActStrategy(llm, { maxIterations: 15, systemPrompt: 'Static system.' }).run('排查一下这个问题。', ctx)) {
      if (!frame.startsWith('\x00')) streamedText += frame
    }

    expect(captured).toHaveLength(6)
    // Step 1: initial request has no trailing tail
    expect(captured[0].options.requestContext).toBeUndefined()
    // Step 2: receives one-shot reportHint after Step 1's progress report
    expect(captured[1].options.requestContext).toContain('当前阶段已汇报')
    // Step 3, 4, 5, 6: reportHint is cleared -> zero trailing tail and strictly append-only prefix
    expect(captured[2].options.requestContext).toBeUndefined()
    expect(captured[3].options.requestContext).toBeUndefined()
    expect(captured[4].options.requestContext).toBeUndefined()
    expect(captured[5].options.requestContext).toBeUndefined()
    expect(captured[3].messages.slice(0, captured[2].messages.length)).toEqual(captured[2].messages)
    expect(captured[4].messages.slice(0, captured[3].messages.length)).toEqual(captured[3].messages)
    expect(captured[5].messages.slice(0, captured[4].messages.length)).toEqual(captured[4].messages)
    // Duplicate intermediate prose on Step 4 was still suppressed by holdReport while Step 1 + final reply streamed
    expect(streamedText).toContain('我先查一下项目里的相关实现。')
    expect(streamedText).not.toContain('重复中间汇报应被静默抑制。')
    expect(streamedText).toContain('排查完成，这是最终结论。')
  })

  it('preserves exact cross-turn tools[] names and order on a fresh ToolRegistry after mid-session compaction', () => {
    const buildScopedRegistry = (includeBrowser = true) => {
      const reg = new ToolRegistry()
      reg.register(trustBuiltinTool({
        name: 'read_file',
        description: 'Read a file.',
        parameters: { type: 'object' },
        execute: async () => ({ success: true, output: 'ok' }),
      }, 'readonly'))
      reg.register(loadToolsTool)
      const deferred = [
        'web_fetch',
        'http_request',
        ...(includeBrowser ? ['browser_open'] : []),
        'delete_file',
        'search_history',
      ]
      for (const name of deferred) {
        reg.register(trustBuiltinTool({
          name,
          description: `Deferred ${name}`,
          parameters: { type: 'object' },
          execute: async () => ({ success: true, output: 'ok' }),
        }, 'readonly'), { description: `Deferred ${name}`, parameters: { type: 'object' } })
      }
      return reg
    }

    // Turn 1: load deferred tools in a specific order, then compact, then load one more tool.
    const turn1Registry = buildScopedRegistry(true)
    turn1Registry.loadForModel(['web_fetch', 'browser_open', 'http_request'])
    const compactedPrefix: Message[] = [
      { id: 'u1', role: 'user', content: 'Analyze release artifacts.' },
      { id: 'a1', role: 'assistant', content: 'Done.' },
    ]
    const retainedContext = {
      version: 1 as const,
      userMessages: [{ id: 'u1', content: 'Analyze release artifacts.' }],
      confirmations: [],
      loadedTools: turn1Registry.loadedModelToolNames(),
    }
    // Engine auto-loads search_history on compaction, then model loads delete_file post-compaction.
    turn1Registry.loadForModel(['search_history'])
    turn1Registry.loadForModel(['delete_file'])

    const postCompactionHistory: Message[] = [
      {
        id: 'sum-1',
        role: 'system',
        content: '【历史上下文摘要】summary',
        metadata: { isCompactSummary: true, retainedContext },
      },
      {
        id: 'a-load',
        role: 'assistant',
        content: '',
        toolCall: { id: 'tc-load', name: 'load_tools', args: { names: ['delete_file'] } },
      },
      {
        id: 't-load',
        role: 'tool',
        toolCallId: 'tc-load',
        toolName: 'load_tools',
        content: JSON.stringify({ loaded: ['delete_file'] }),
        metadata: { status: 'succeeded', success: true },
      },
      { id: 'u2', role: 'user', content: 'Follow-up question on the next turn.' },
    ]
    const turn1LastTools = turn1Registry.listForRequest(postCompactionHistory).map(t => t.name)

    // Turn 2: fresh ToolRegistry must produce the exact same tools[] names and order.
    const turn2Registry = buildScopedRegistry(true)
    const turn2Tools = turn2Registry.listForRequest(postCompactionHistory).map(t => t.name)
    expect(turn2Tools).toEqual(turn1LastTools)
    expect(turn2Tools.slice(2)).toEqual(['web_fetch', 'browser_open', 'http_request', 'search_history', 'delete_file'])

    // Security boundary: if browser_open is disabled/unregistered on Turn 2, it is never re-exposed.
    const restrictedTurn2 = buildScopedRegistry(false)
    const restrictedTools = restrictedTurn2.listForRequest(postCompactionHistory).map(t => t.name)
    expect(restrictedTools).not.toContain('browser_open')
    expect(restrictedTools.slice(2)).toEqual(['web_fetch', 'http_request', 'search_history', 'delete_file'])

    // Legacy summary without loadedTools still restores search_history + post-compaction load_tools cleanly.
    const legacyHistory: Message[] = [
      {
        id: 'sum-legacy',
        role: 'system',
        content: '【历史上下文摘要】legacy summary',
        metadata: { isCompactSummary: true },
      },
      ...postCompactionHistory.slice(1),
    ]
    const legacyRegistry = buildScopedRegistry(true)
    expect(legacyRegistry.listForRequest(legacyHistory).map(t => t.name).slice(2)).toEqual(['search_history', 'delete_file'])
    expect(compactedPrefix.length).toBe(2)
  })

  it('keeps zero trailing requestContext across tool-approval resume (both warm cache and cold restart)', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    vi.spyOn(workspaceManager, 'getPaths').mockReturnValue(['/resume-project'])
    setSecurityMode('prefix-stability', 'session-tool-resume-cache', 'standard')

    const persisted: Message[] = []
    let msgSeq = 0
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'execute_cmd',
      description: 'Run command.',
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: 'cmd ok' }),
    }, 'readonly'))
    registry.register(trustBuiltinTool({
      name: 'read_file',
      description: 'Read file.',
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: 'file ok' }),
    }, 'readonly'))

    const makeCtx = (extra?: Partial<AgentContext>): AgentContext => ({
      tenantId: 'prefix-stability',
      sessionId: 'session-tool-resume-cache',
      rootRunId: 'run-resume-1',
      turnId: 'turn-resume-1',
      userMessageId: 'u-resume-1',
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: '/resume-project',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `msg-${++msgSeq}`
          persisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => persisted.map(m => ({ ...m })),
        getFullHistory: async () => persisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      ...extra,
    } as unknown as AgentContext)

    // Attempt 1: initial turn folds runtime context into u-resume-1 and stops after execute_cmd call
    const attempt1Captured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const llm1: LLMAdapter = {
      model: 'scripted',
      provider: 'scripted',
      countTokens: () => 0,
      complete: vi.fn(),
      stream: async function* (messages, options) {
        attempt1Captured.push({ messages: structuredClone(messages), options: options! })
        if (attempt1Captured.length === 1) {
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-cmd-1', name: 'execute_cmd', args: '{}' }] }
        } else {
          yield { done: true, content: 'attempt1 done' }
        }
      },
    }
    for await (const _frame of new ReActStrategy(llm1, { maxIterations: 5, systemPrompt: 'Static.' }).run('Inspect repo.', makeCtx())) { /* drain */ }
    // Simulate approval parking right before execute_cmd executes (keep assistant tool call, drop tool result)
    while (persisted.length && persisted[persisted.length - 1].role !== 'assistant') persisted.pop()
    if (persisted[persisted.length - 1]?.toolCall?.id !== 'tc-cmd-1') {
      persisted.pop()
      persisted.pop()
    }
    const parkedCall = persisted[persisted.length - 1].toolCall!
    expect(parkedCall.id).toBe('tc-cmd-1')

    // Attempt 2 (warm process): resumeToolCall restores cached anchor baseline -> even step 1 has zero trailing tail!
    const warmCaptured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const llmWarm: LLMAdapter = {
      model: 'scripted',
      provider: 'scripted',
      countTokens: () => 0,
      complete: vi.fn(),
      stream: async function* (messages, options) {
        warmCaptured.push({ messages: structuredClone(messages), options: options! })
        if (warmCaptured.length <= 2) {
          yield { done: true, toolCalls: [{ index: 0, id: `tc-warm-${warmCaptured.length}`, name: 'read_file', args: JSON.stringify({ path: `warm-${warmCaptured.length}.ts` }) }] }
        } else {
          yield { done: true, content: 'warm resumed done' }
        }
      },
    }
    const warmCtx = makeCtx({
      resumeToolCall: { toolCall: parkedCall, decision: 'approved', messageId: 'pending-1' },
    })
    for await (const _frame of new ReActStrategy(llmWarm, { maxIterations: 10, systemPrompt: 'Static.' }).run(null, warmCtx)) { /* drain */ }
    expect(warmCaptured).toHaveLength(3)
    expect(warmCaptured[0].options.requestContext).toBeUndefined()
    expect(warmCaptured[1].options.requestContext).toBeUndefined()
    expect(warmCaptured[2].options.requestContext).toBeUndefined()
    // Original user anchor bytes stayed 100% identical to Attempt 1
    expect(warmCaptured[0].messages[0]).toEqual(attempt1Captured[0].messages[0])
    expect(warmCaptured[2].messages.slice(0, warmCaptured[1].messages.length)).toEqual(warmCaptured[1].messages)

    // Attempt 3 (cold restart): folded cache cleared -> step 1 sends snapshot once & locks continuationBaseline, step 2+ has zero tail!
    clearFoldedTurnContextCacheForTests()
    const coldPersisted = persisted.slice(0, 2).map(m => ({ ...m }))
    const coldCaptured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const llmCold: LLMAdapter = {
      model: 'scripted',
      provider: 'scripted',
      countTokens: () => 0,
      complete: vi.fn(),
      stream: async function* (messages, options) {
        coldCaptured.push({ messages: structuredClone(messages), options: options! })
        if (coldCaptured.length <= 2) {
          yield { done: true, toolCalls: [{ index: 0, id: `tc-cold-${coldCaptured.length}`, name: 'read_file', args: JSON.stringify({ path: `cold-${coldCaptured.length}.ts` }) }] }
        } else {
          yield { done: true, content: 'cold resumed done' }
        }
      },
    }
    const coldCtx = makeCtx({
      resumeToolCall: { toolCall: parkedCall, decision: 'approved', messageId: 'pending-2' },
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `cold-${++msgSeq}`
          coldPersisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => coldPersisted.map(m => ({ ...m })),
        getFullHistory: async () => coldPersisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      } as unknown as AgentContext['history'],
    })
    for await (const _frame of new ReActStrategy(llmCold, { maxIterations: 10, systemPrompt: 'Static.' }).run(null, coldCtx)) { /* drain */ }
    expect(coldCaptured).toHaveLength(3)
    expect(coldCaptured[0].options.requestContext).toContain('本次模型请求环境')
    expect(coldCaptured[1].options.requestContext).toBeUndefined()
    expect(coldCaptured[2].options.requestContext).toBeUndefined()
    expect(coldCaptured[2].messages.slice(0, coldCaptured[1].messages.length)).toEqual(coldCaptured[1].messages)
  })

  it('re-anchors foldedTurnBaseline with latest plan after a second compaction keeps the same retained user anchor id', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    vi.spyOn(workspaceManager, 'getPaths').mockReturnValue(['/multi-compact-project'])
    setSecurityMode('prefix-stability', 'session-multi-compact-plan', 'safe')

    let currentPlan: {
      revision: number
      updatedAt: number
      plan: Array<{ id: string; step: string; status: 'pending' | 'in_progress' | 'completed'; kind: 'goal' }>
    } = {
      revision: 1,
      updatedAt: 1,
      plan: [{ id: 'p-1', step: 'Initial goal', status: 'in_progress', kind: 'goal' }],
    }
    vi.spyOn(TodoStore.prototype, 'getPlan').mockImplementation(async () => structuredClone(currentPlan))

    let persisted: Message[] = []
    let msgSeq = 0
    const captured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'plan_update',
      description: 'Update plan.',
      parameters: { type: 'object' },
      execute: async () => {
        currentPlan = {
          revision: 2,
          updatedAt: 2,
          plan: [
            { id: 'p-1', step: 'Initial goal', status: 'completed' as const, kind: 'goal' as const },
            { id: 'p-2', step: 'Second goal after summary #1', status: 'in_progress' as const, kind: 'goal' as const },
          ],
        }
        return {
          success: true,
          output: JSON.stringify(currentPlan),
          metadata: { internalControl: 'plan', planRevision: 2 },
        }
      },
    }, 'readonly'))
    registry.register(trustBuiltinTool({
      name: 'read_file',
      description: 'Read file.',
      parameters: { type: 'object' },
      execute: async (args: any) => {
        if (args?.mode === 'compact-1' || args?.mode === 'compact-2') {
          const summaryId = args.mode === 'compact-1' ? 'sum-epoch-1' : 'sum-epoch-2'
          const summaryText = args.mode === 'compact-1' ? 'Summary #1 text.' : 'Summary #2 archived plan_update rev=2.'
          persisted = [
            {
              id: summaryId,
              role: 'system',
              content: summaryText,
              metadata: {
                isCompactSummary: true,
                retainedContext: {
                  version: 1,
                  userMessages: [{ id: 'u-orig-1', content: 'Long multi-compaction task.' }],
                  confirmations: [],
                },
              },
            },
          ]
        }
        return { success: true, output: 'ok' }
      },
    }, 'readonly'))

    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-multi-compact-plan',
      rootRunId: 'run-mc-1',
      turnId: 'turn-mc-1',
      userMessageId: 'u-orig-1',
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: '/multi-compact-project',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `mc-${++msgSeq}`
          persisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => persisted.map(m => ({ ...m })),
        getFullHistory: async () => persisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

    let step = 0
    const llm: LLMAdapter = {
      model: 'scripted',
      provider: 'scripted',
      countTokens: () => 0,
      complete: vi.fn(),
      stream: async function* (messages, options) {
        captured.push({ messages: structuredClone(messages), options: options! })
        step++
        if (step === 1) yield { done: true, toolCalls: [{ index: 0, id: 'c1', name: 'read_file', args: '{"mode":"compact-1"}' }] }
        else if (step === 2) yield { done: true, toolCalls: [{ index: 0, id: 'c2', name: 'plan_update', args: '{}' }] }
        else if (step === 3) yield { done: true, toolCalls: [{ index: 0, id: 'c3', name: 'read_file', args: '{"mode":"compact-2"}' }] }
        else if (step === 4) yield { done: true, toolCalls: [{ index: 0, id: 'c4', name: 'read_file', args: '{"path":"after-compact-1.ts"}' }] }
        else if (step === 5) yield { done: true, toolCalls: [{ index: 0, id: 'c5', name: 'read_file', args: '{"path":"after-compact-2.ts"}' }] }
        else yield { done: true, content: 'All done.' }
      },
    }

    for await (const _frame of new ReActStrategy(llm, { maxIterations: 15, systemPrompt: 'Static.' }).run('Long multi-compaction task.', ctx)) { /* drain */ }

    expect(captured).toHaveLength(6)
    // After compaction #2 (step 4..6), the retained user anchor has the SAME id, yet re-anchors with rev=2 plan
    // so steps 4, 5, 6 emit ZERO trailing requestContext and stay strictly append-only!
    expect(captured[3].options.requestContext).toBeUndefined()
    expect(captured[4].options.requestContext).toBeUndefined()
    expect(captured[5].options.requestContext).toBeUndefined()
    const retainedUserAtStep4 = captured[3].messages.find(m => m.role === 'user' && m.metadata?.retainedFromCompaction)
    expect(String(retainedUserAtStep4?.content ?? '')).toContain('Second goal after summary #1')
    expect(captured[4].messages.slice(0, captured[3].messages.length)).toEqual(captured[3].messages)
    expect(captured[5].messages.slice(0, captured[4].messages.length)).toEqual(captured[4].messages)
  })

  it('delivers mid-turn securityMode env change once and advances baseline so later steps have zero trailing tail', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    vi.spyOn(workspaceManager, 'getPaths').mockReturnValue(['/env-advance-project'])
    setSecurityMode('prefix-stability', 'session-env-advance', 'standard')

    const persisted: Message[] = []
    let msgSeq = 0
    const captured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'read_file',
      description: 'Read file.',
      parameters: { type: 'object' },
      execute: async (args: any) => {
        if (args?.mode === 'switch-full') setSecurityMode('prefix-stability', 'session-env-advance', 'full-access')
        else if (args?.mode === 'switch-safe') setSecurityMode('prefix-stability', 'session-env-advance', 'safe')
        return { success: true, output: 'ok' }
      },
    }, 'readonly'))

    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-env-advance',
      rootRunId: 'run-env-1',
      turnId: 'turn-env-1',
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: '/env-advance-project',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `env-${++msgSeq}`
          persisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => persisted.map(m => ({ ...m })),
        getFullHistory: async () => persisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

    let step = 0
    const llm: LLMAdapter = {
      model: 'scripted',
      provider: 'scripted',
      countTokens: () => 0,
      complete: vi.fn(),
      stream: async function* (messages, options) {
        captured.push({ messages: structuredClone(messages), options: options! })
        step++
        if (step === 1) yield { done: true, toolCalls: [{ index: 0, id: 'e1', name: 'read_file', args: '{"mode":"switch-full"}' }] }
        else if (step === 2) yield { done: true, toolCalls: [{ index: 0, id: 'e2', name: 'read_file', args: '{"path":"s2.ts"}' }] }
        else if (step === 3) yield { done: true, toolCalls: [{ index: 0, id: 'e3', name: 'read_file', args: '{"path":"s3.ts"}' }] }
        else if (step === 4) yield { done: true, toolCalls: [{ index: 0, id: 'e4', name: 'read_file', args: '{"mode":"switch-safe"}' }] }
        else if (step === 5) yield { done: true, toolCalls: [{ index: 0, id: 'e5', name: 'read_file', args: '{"path":"s5.ts"}' }] }
        else yield { done: true, content: 'Done.' }
      },
    }

    for await (const _frame of new ReActStrategy(llm, { maxIterations: 15, systemPrompt: 'Static.' }).run('Check files.', ctx)) { /* drain */ }

    expect(captured).toHaveLength(6)
    // Step 1: folded into user anchor -> no tail
    expect(captured[0].options.requestContext).toBeUndefined()
    // Step 2: mode changed standard -> full-access -> delivered ONCE in tail
    expect(captured[1].options.requestContext).toContain('"securityMode":"full-access"')
    // Step 3 & Step 4: baseline advanced -> zero trailing tail and strictly append-only prefix
    expect(captured[2].options.requestContext).toBeUndefined()
    expect(captured[3].options.requestContext).toBeUndefined()
    expect(captured[3].messages.slice(0, captured[2].messages.length)).toEqual(captured[2].messages)
    // Step 5: mode changed again full-access -> safe -> delivered ONCE again
    expect(captured[4].options.requestContext).toContain('"securityMode":"safe"')
    // Step 6: baseline advanced again -> zero trailing tail
    expect(captured[5].options.requestContext).toBeUndefined()
  })

  it('emits Turn->Item dual-track frames without mutating outbound LLM prefix or leaking turnItem metadata', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    vi.spyOn(workspaceManager, 'getPaths').mockReturnValue(['/turn-item-project'])
    setSecurityMode('prefix-stability', 'session-turn-item', 'safe')

    const { decodeStreamChunk } = await import('../../stream-pipeline/stream-projection.js')
    const persisted: Message[] = []
    const captured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: 'ok' }),
    }, 'readonly'))

    let msgSeq = 0
    const ctx = {
      sessionId: 'session-turn-item',
      tenantId: 'prefix-stability',
      rootRunId: 'run-turn-item-1',
      turnId: 'turn-item-1',
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: '/turn-item-project',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `ti-${++msgSeq}`
          persisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => persisted.map(m => ({ ...m })),
        getFullHistory: async () => persisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as AgentContext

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
          yield { done: false, reasoningContent: 'Inspecting workspace first.' }
          yield { done: false, content: '先读取文件确认内容：' }
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-1', name: 'read_file', args: '{"path":"a.ts"}' }] }
        } else {
          yield { done: false, reasoningContent: 'Ready to answer.' }
          yield { done: false, content: '检查完成，一切正常。' }
          yield { done: true }
        }
      },
    }

    const frames: string[] = []
    for await (const frame of new ReActStrategy(llm, { maxIterations: 10, systemPrompt: 'Static system.' }).run('帮我检查 a.ts', ctx)) {
      frames.push(frame)
    }

    const turnItems = frames
      .filter(f => f.startsWith('\x00__turn_item__'))
      .map(f => decodeStreamChunk(f)?.turnItem as Record<string, unknown>)
    expect(turnItems).toEqual([
      expect.objectContaining({ kind: 'reasoning', phase: 'started', role: 'process' }),
      expect.objectContaining({ kind: 'answer', phase: 'started' }),
      expect.objectContaining({ kind: 'reasoning', phase: 'completed', role: 'process' }),
      expect.objectContaining({ kind: 'narration', phase: 'completed', role: 'process' }),
      expect.objectContaining({ kind: 'reasoning', phase: 'started', role: 'process' }),
      expect.objectContaining({ kind: 'answer', phase: 'started' }),
      expect.objectContaining({ kind: 'reasoning', phase: 'completed', role: 'process' }),
      expect.objectContaining({ kind: 'answer', phase: 'completed', role: 'answer' }),
    ])

    // Prompt cache prefix guarantee: systemPrompt, tools, and step-1 prefix messages stay byte-identical.
    expect(captured).toHaveLength(2)
    expect(captured[1].options.systemPrompt).toBe(captured[0].options.systemPrompt)
    expect(JSON.stringify(captured[1].options.tools)).toBe(JSON.stringify(captured[0].options.tools))
    expect(captured[1].messages.slice(0, captured[0].messages.length)).toEqual(captured[0].messages)
    // Outbound LLM message payload must never expose presentation-only turnItem metadata.
    const serializedStep2 = JSON.stringify(captured[1].messages.map(({ metadata: _m, ...rest }) => rest))
    expect(serializedStep2).not.toContain('turnItemId')
    expect(serializedStep2).not.toContain('turnItemKind')
    expect(serializedStep2).not.toContain('__turn_item__')
  })
})
