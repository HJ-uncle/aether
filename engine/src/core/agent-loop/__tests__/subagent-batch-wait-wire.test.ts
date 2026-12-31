import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClient, type Client } from '@libsql/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message } from '../../agent-context/types.js'
import type { LLMAdapter } from '../../llm-adapter/types.js'
import { OpenAIAdapter } from '../../llm-adapter/openai.js'
import { OpenAIResponsesAdapter } from '../../llm-adapter/openai-responses.js'
import { GoogleAdapter } from '../../llm-adapter/google.js'
import { AnthropicAdapter } from '../../llm-adapter/anthropic.js'
import { ToolRegistry } from '../../tool-registry/registry.js'
import { ReActStrategy } from '../react.js'
import { CHILD_RESULT_REVIEW_PROMPT } from '../child-result-review.js'
import { isAsyncSubagentNotification, resultMessage } from '../../subagent/projection.js'
import type { SubagentRunView } from '../../subagent/types.js'
import { subagentWaitTool } from '../../../tools/subagent/async-tools.js'
import { trustBuiltinTool } from '../../../security/tool-policy.js'
import { clearSecurityMode, setSecurityMode } from '../../../security/policy-engine.js'
import * as database from '../../../storage/sqlite/db.js'
vi.mock('../../../security/guarded-http.js', () => ({
  guardedHttp: (url: string, _ctx: unknown, _source: string, options: RequestInit) => fetch(url, options),
}))
vi.mock('../../subagent/dependency-hooks.js', () => ({
  readHookSnapshot: async () => ({ revision: 0, hooks: [], hasHooks: false, activeHookCount: 0, managedRunIds: [], suppressedRunIds: [] }),
  takeDependencyWait: () => false,
}))

const fixture = vi.hoisted(() => ({ waitMany: vi.fn(), waitOne: vi.fn(), projection: vi.fn(), rows: vi.fn(),
  assert: vi.fn(), binding: { kind: 'root', tenantId: 'batch-wait-wire', sessionId: 'parent', rootSessionId: 'parent',
    rootRunId: 'root', turnId: 'turn' } }))
// Runner scheduling and execution authority are controlled at this protocol boundary.
// This suite proves ReAct/provider serialization, not real runner/DB lifecycle behavior.
vi.mock('../../collaboration/execution-owner.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../collaboration/execution-owner.js')>(),
  assertOwnedDispatch: vi.fn(),
  serviceForOwner: () => ({ db, producerForExecution: () => ({}), collaboration: {
    executionBinding: () => fixture.binding, store: { assertProducer: fixture.assert, executionInvocations: fixture.rows },
  } }),
}))
vi.mock('../../subagent/runner.js', () => ({ getSubagentRunner: () => ({
  waitManyOwned: fixture.waitMany, waitOwned: fixture.waitOne, store: { ownedParentProjection: fixture.projection },
}) }))
vi.mock('../../../storage/todo/index.js', () => ({ TodoStore: class { async list() { return [] } } }))
vi.mock('../../../storage/results/index.js', () => ({ finalResults: {
  stalePaths: async () => [], prepare: async () => undefined, retainToolImages: async () => [],
}, TOOL_RESULT_IMAGE_ASSETS: '__aetherResultImageAssets' }))

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(yes => { resolve = yes })
  return { promise, resolve }
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
let root: string, db: Client
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aether-wait-wire-')))
  vi.stubEnv('AUTH_ENABLED', 'false')
  vi.stubEnv('OSM_MODE', 'balanced')
  vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
  vi.stubEnv('DATA_DIR', path.join(root, 'agent.db'))
  db = createClient({ url: 'file::memory:' })
  vi.spyOn(database, 'getDb').mockReturnValue(db)
  setSecurityMode(fixture.binding.tenantId, fixture.binding.sessionId, 'safe')
  fixture.waitMany.mockReset(); fixture.waitOne.mockReset()
  fixture.rows.mockReset().mockResolvedValue([])
  fixture.assert.mockReset().mockResolvedValue(undefined)
  fixture.projection.mockReset().mockResolvedValue({ acknowledged: true, disposition: 'appended' })
})
afterEach(() => {
  clearSecurityMode(fixture.binding.tenantId, fixture.binding.sessionId)
  clearSecurityMode('default', 'model-gateway')
  db.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals()
  if (path.dirname(root) !== fs.realpathSync.native(os.tmpdir()) || !path.basename(root).startsWith('aether-wait-wire-')) throw new Error('Unsafe fixture cleanup')
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
})

describe('batch subagent wait through ReAct and provider serialization', () => {
  it('accepts only terminal notifications matching the run and its parent call, not quoted or synchronous results', () => {
    const run = { runId: 'child', parentToolCallId: 'start', parentToolName: 'subagent_start', status: 'cancelled' } as SubagentRunView
    const note = resultMessage(run)
    expect(isAsyncSubagentNotification(note)).toBe(true)
    expect(isAsyncSubagentNotification({ ...note, metadata: undefined })).toBe(false)
    expect(isAsyncSubagentNotification({ ...note, id: 'subagent-result:other' })).toBe(false)
    expect(isAsyncSubagentNotification({ ...note, toolCallId: 'start' })).toBe(false)
    expect(isAsyncSubagentNotification({ ...note, metadata: { ...note.metadata, subagent: { ...run, parentToolCallId: 'other' } } })).toBe(false)
    expect(isAsyncSubagentNotification(resultMessage({ ...run, parentToolName: 'subagent' }))).toBe(false)
    expect(isAsyncSubagentNotification(resultMessage({ ...run, status: 'running' }))).toBe(false)
  })

  it.each([
    ['openai', 'fixture', false], ['anthropic', 'fixture', false],
    ['openai', 'gemini-helium', false], ['openai-responses', 'gemini-helium', false], ['google', 'native-alias', false],
    ['openai', 'gemini-helium', true],
  ] as const)('%s/%s sends one follow-up after all three results (existing report hint: %s)', async (provider, model, report) => {
    const history: Message[] = [], requests: Message[][] = [], wire: any[] = []
    const bodies = ['CHILD_BODY_ALPHA_739', 'CHILD_BODY_BRAVO_853', 'CHILD_BODY_CHARLIE_967']
    const runs = bodies.map((body, index): SubagentRunView => ({
      schemaVersion: 2, view: 'summary', runId: `child-${index}`, tenantId: fixture.binding.tenantId,
      rootSessionId: 'parent', parentSessionId: 'parent', parentConversationId: 'parent', parentMessageId: 'user',
      parentToolCallId: `start-${index}`, parentToolName: 'subagent_start', childSessionId: `child-session-${index}`,
      task: `Task ${index}`, description: `Task ${index}`, modelId: 'fixture', status: 'succeeded', lastSeq: 4,
      createdAt: 1, updatedAt: 2, finishedAt: 2, stopReason: 'completed', resultSummary: body, usage: {}, toolCalls: [],
      transcriptRef: `fixture-${index}.jsonl`, toolCount: 0, activeToolCount: 0,
      coverage: { asOfSeq: 4, toolCount: 0, includedToolCount: 0, activeToolCount: 0, includedActiveToolCount: 0,
        ids: [], hasMore: false, truncated: false, completeness: 'complete' },
    }))
    const ids = runs.map(run => run.runId), ready = deferred(), gates = runs.map(() => deferred())
    fixture.rows.mockResolvedValue(runs.map(run => ({ runId: run.runId, terminal: true, seq: run.lastSeq })))
    fixture.waitMany.mockImplementation(async (_ctx, selectedIds) => {
      expect(selectedIds).toEqual(ids)
      ready.resolve()
      const results = await Promise.all(runs.map(async (run, index) => {
        await gates[index].promise
        history.push(resultMessage(run))
        return { state: 'completed', run }
      }))
      return { state: 'completed', runs: results }
    })
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool(subagentWaitTool, 'readonly'))
    const ctx = { ...fixture.binding, executionOwner: {}, toolProfile: 'general',
      workspacePaths: [root], workspaceDir: root, projectRoot: root, cwd: root, tokenBudget: 100_000,
      signal: new AbortController().signal, tools: registry, memoryScopes: [],
      history: { append: async (message: Message) => { history.push(message); return message.id ?? 'saved' },
        getHistory: async () => [...history], getRawTokenCount: async () => 0 },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      wire.push(JSON.parse(String(init?.body)))
      if (provider === 'google') return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })
      if (provider === 'openai-responses') return Response.json({ id: 'resp_1', model, status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] })
      return Response.json(provider === 'openai'
        ? { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } }
        : { id: 'fixture', type: 'message', role: 'assistant', model: 'fixture', content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 10 } })
    }))
    const args = [model, 'fixture-key', 'https://model.invalid/v1'] as const
    const serializer = provider === 'google' ? new GoogleAdapter(...args)
      : provider === 'openai-responses' ? new OpenAIResponsesAdapter(...args)
      : provider === 'anthropic' ? new AnthropicAdapter(...args) : new OpenAIAdapter(...args, true)
    const llm: LLMAdapter = { provider: serializer.provider, model, complete: vi.fn(), countTokens: () => 0,
      stream: async function* (messages, options) {
        requests.push(structuredClone(messages))
        // Actual adapter/fetch serialization, deterministic local response, no model call.
        await serializer.complete(messages, options)
        yield { done: false, promptTokens: 100, completionTokens: 0 }
        if (requests.length === 1) yield { done: true, promptTokens: 100, completionTokens: 10,
          content: report ? '我先汇总子代理的检查结果。' : undefined,
          toolCalls: [{ id: 'wait-batch', index: 0, name: 'subagent_wait', args: JSON.stringify({ runIds: ids, timeoutMs: 60_000 }) }] }
        else yield { done: true, promptTokens: 100, completionTokens: 10, content: 'Reviewed and integrated the three completed tasks.' }
      } }
    const execution = (async () => {
      for await (const _frame of new ReActStrategy(llm, { maxIterations: 3 }).run('Collect and review all three child results together.', ctx)) { /* settle */ }
    })()
    try {
      await Promise.race([ready.promise, execution.then(() => { throw new Error('ReAct ended before entering batch wait') })])
      expect(requests).toHaveLength(1); expect(wire).toHaveLength(1)
      for (let i = 0; i < gates.length - 1; i++) {
        gates[i].resolve(); await tick()
        expect(history.filter(message => message.id?.startsWith('subagent-result:'))).toHaveLength(i + 1)
        expect(requests).toHaveLength(1); expect(wire).toHaveLength(1)
      }
      gates.at(-1)!.resolve()
      await execution
    } finally {
      gates.forEach(gate => gate.resolve())
      await execution
    }
    expect(fixture.waitMany).toHaveBeenCalledTimes(1)
    expect(fixture.waitMany).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'parent' }), ids, { timeoutMs: 60_000 })
    expect(fixture.waitOne).not.toHaveBeenCalled()
    expect(requests).toHaveLength(2); expect(wire).toHaveLength(2)
    const results = requests[1].filter(message => message.role === 'tool')
    expect(results).toHaveLength(1)
    expect(results[0].toolCallId).toBe('wait-batch')
    expect(results[0].metadata?.success).toBe(true)
    expect(results[0].metadata?.outputTruncated).not.toBe(true)
    const receipt = JSON.parse(String(results[0].content))
    expect(receipt.state).toBe('completed')
    expect(receipt.runs).toEqual(runs.map(run => expect.objectContaining({ state: 'completed', runId: run.runId,
      status: 'succeeded', projection: 'appended', resultMessageId: 'subagent-result:' + run.runId })))
    for (const [index, body] of bodies.entries()) {
      expect(String(results[0].content)).not.toContain(body)
      const notifications = requests[1].filter(message => message.id === 'subagent-result:' + ids[index])
      expect(notifications).toHaveLength(1)
      expect(String(notifications[0].content)).toContain(body)
      expect(JSON.stringify(wire[0]).split(body)).toHaveLength(1)
      expect(JSON.stringify(wire[1]).split(body)).toHaveLength(2)
    }
    const followup = wire[1].messages ?? wire[1].contents ?? wire[1].input
    if (provider === 'google') {
      const parts = followup.flatMap((message: any) => message.parts)
      expect(parts.filter((p: any) => p.functionResponse).map((p: any) => p.functionResponse.response)).toEqual([receipt])
    } else if (provider === 'openai-responses') {
      const outputs = followup.filter((item: any) => item.type === 'function_call_output')
      expect(outputs).toHaveLength(1)
      expect(JSON.parse(outputs[0].output)).toEqual(receipt)
    } else {
      const wireResults = provider === 'openai' ? followup.filter((message: any) => message.role === 'tool')
        : followup.flatMap((message: any) => Array.isArray(message.content) ? message.content.filter((block: any) => block.type === 'tool_result') : [])
      expect(wireResults).toHaveLength(1)
      expect(JSON.parse(wireResults[0].content)).toEqual(receipt)
    }
    expect(requests[1].at(-1)).toMatchObject({ role: 'assistant', id: 'subagent-result:' + ids.at(-1) })
    expect(history.filter(message => message.role === 'user')).toHaveLength(1)
    expect(JSON.stringify(history)).not.toContain(CHILD_RESULT_REVIEW_PROMPT)
    expect(JSON.stringify(wire[0])).not.toContain(CHILD_RESULT_REVIEW_PROMPT)
    if (report) {
      expect(followup.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining('当前阶段已汇报') })
      expect(JSON.stringify(followup)).not.toContain(CHILD_RESULT_REVIEW_PROMPT)
    } else if (provider === 'google' || model === 'gemini-helium') {
      expect(followup.at(-1).role).toBe('user')
      expect(JSON.stringify(followup.at(-1))).toContain(CHILD_RESULT_REVIEW_PROMPT)
      expect(JSON.stringify(followup).split(CHILD_RESULT_REVIEW_PROMPT)).toHaveLength(2)
    } else {
      expect(JSON.stringify(followup)).not.toContain(CHILD_RESULT_REVIEW_PROMPT)
    }
    expect(history.filter(message => message.role === 'assistant' && message.usage).map(message => message.usage?.promptTokens)).toEqual([100, 100])
  })
})
