import { describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../agent-context/index.js'
import { ExecutionCoordinator } from '../execution-coordinator.js'

const item = { call: { id: 'w', name: 'write_file', args: { path: 'one.txt', data: 'one' } }, messageId: 'msg' }
const resume = { decision: 'approved' as const, toolCall: item.call }
const routes = [
  { kind: 'ordinary' as const, items: [item], block: () => undefined },
  { kind: 'approved' as const, item, resume },
  { kind: 'deferred' as const, items: [item], prior: {} },
]
function fixture() {
  const execute = vi.fn(async (_name: string, _args: unknown, _ctx: AgentContext) => ({ success: true, output: 'ok' }))
  const preflight = vi.fn()
  const ctx = { sessionId: 's', tools: { execute, preflight, executionMode: () => 'serial' } } as unknown as AgentContext
  return { ctx, execute, preflight }
}

describe.each(routes)('$kind governance', route => {
  it.each(['observe', 'advisory', 'enforce'] as const)('records intent before dispatch and observes one receipt in %s', async mode => {
    const { ctx, execute, preflight } = fixture()
    if (route.kind === 'deferred') Object.assign(ctx, { resumeToolCall: resume, approvedToolCallId: 'other' })
    const coordinator = await ExecutionCoordinator.restore(ctx, mode, false)
    const intent = vi.spyOn(coordinator.journal, 'begin')
    const observe = vi.spyOn(coordinator.journal.tracker, 'observeBatch')
    const batch = await coordinator.dispatch(ctx, route)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(preflight).toHaveBeenCalledTimes(route.kind === 'approved' ? 0 : 1)
    expect(execute.mock.calls[0][2].approvedToolCallId).toBe(route.kind === 'approved' ? 'w' : undefined)
    expect(intent).toHaveBeenCalledTimes(1)
    expect(intent.mock.invocationCallOrder[0]).toBeLessThan(execute.mock.invocationCallOrder[0])
    expect(observe).not.toHaveBeenCalled()
    await coordinator.settle([item], batch)
    expect(observe).toHaveBeenCalledTimes(1)
    expect(coordinator.journal.round).toBe(1)
  })
  it('respects admission without writing intent or charging failures', async () => {
    const { ctx, execute } = fixture()
    const coordinator = await ExecutionCoordinator.restore(ctx, 'observe', false)
    const admission = vi.spyOn(coordinator.journal.governor, 'admission').mockReturnValue('blocked')
    const intent = vi.spyOn(coordinator.journal, 'begin')
    const batch = await coordinator.dispatch(ctx, route)
    expect(batch.results[0].metadata?.governanceBlocked).toBe(true)
    await coordinator.settle([item], batch)
    expect(intent).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(admission).toHaveBeenCalledWith(expect.anything(), true)
    expect(coordinator.journal.tracker.checkpoint().consecutive).toBe(0)
  })
  it('does not execute after cancellation during intent persistence', async () => {
    const { ctx, execute } = fixture()
    const abort = new AbortController()
    const coordinator = await ExecutionCoordinator.restore(ctx, 'advisory', false)
    vi.spyOn(coordinator.journal, 'begin').mockImplementation(async () => abort.abort())
    const batch = await coordinator.dispatch({ ...ctx, signal: abort.signal }, route)
    expect(batch.results[0].status).toBe('cancelled')
    expect(execute).not.toHaveBeenCalled()
  })
})

it.each(['readonly', 'serial'])('keeps repeated reports and failures advisory in %s mode', async mode => {
  vi.stubEnv('MAX_CONSECUTIVE_FAILURES', '')
  try {
    const { ctx } = fixture()
    Object.assign(ctx.tools, { executionMode: () => mode })
    const coordinator = await ExecutionCoordinator.restore(ctx, 'advisory', false)
    const read = { ...item, call: { id: 'r', name: 'read_file', args: { path: 'test' } } }
    const admission = vi.spyOn(coordinator.journal.governor, 'admission')
    for (let i = 0; i < 24; i++) {
      coordinator.report()
      await coordinator.settle([read], { results: [{ success: false, status: 'failed', output: 'ENOENT' }] })
      expect(coordinator.failureStop).toBeUndefined()
      expect([...coordinator.journal.warnings(), coordinator.reportHint].filter(Boolean).length).toBeLessThanOrEqual(1)
    }
    await coordinator.dispatch(ctx, { kind: 'ordinary', items: [read], block: () => undefined })
    expect(admission).toHaveBeenCalledWith(expect.anything(), mode !== 'readonly')
    vi.stubEnv('MAX_CONSECUTIVE_FAILURES', '2')
    await coordinator.settle([read], { results: [{ success: false, status: 'failed', output: 'ENOENT' }] })
    expect(coordinator.failureStop).toBeTruthy()
  } finally { vi.unstubAllEnvs() }
})

it('circuit-breaks repeated deterministic parameter errors in advisory mode and stops persistent retries', async () => {
  vi.stubEnv('MAX_CONSECUTIVE_FAILURES', '')
  try {
    const { ctx, execute } = fixture()
    const coordinator = await ExecutionCoordinator.restore(ctx, 'advisory', false)
    const badDelete = (id: string, p: string) => ({
      call: { id, name: 'delete_file', args: { path: p, paths: ['other.txt'] } },
      messageId: 'msg',
    })
    const conflict = { success: false, status: 'failed' as const, output: 'delete_file 参数冲突：path 与 paths 不能同时传入' }
    for (let i = 1; i <= 8; i++) {
      await coordinator.settle([badDelete(`d${i}`, `a-${i}.txt`)], { results: [conflict] })
    }
    expect(coordinator.failureStop).toBeUndefined()
    // Attempt 9 with the same broken key shape is blocked before execution.
    const blocked1 = await coordinator.dispatch(ctx, { kind: 'ordinary', items: [badDelete('d9', 'x.txt')], block: () => undefined })
    expect(execute).not.toHaveBeenCalled()
    expect(blocked1.results[0].metadata?.governanceBlocked).toBe(true)
    expect(blocked1.results[0].output).toContain('硬熔断')
    await coordinator.settle([badDelete('d9', 'x.txt')], blocked1)
    expect(coordinator.failureStop).toBeUndefined()

    // A corrected argument shape is allowed through.
    const fixed = { call: { id: 'fixed', name: 'delete_file', args: { paths: ['other.txt'] } }, messageId: 'msg' }
    const allowed = await coordinator.dispatch(ctx, { kind: 'ordinary', items: [fixed], block: () => undefined })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(allowed.results[0].success).toBe(true)

    // If the model instead keeps ignoring the circuit-breaker refusal, failureStop halts the runaway turn.
    const blocked2 = await coordinator.dispatch(ctx, { kind: 'ordinary', items: [badDelete('d10', 'y.txt')], block: () => undefined })
    expect(blocked2.results[0].metadata?.governanceBlocked).toBe(true)
    await coordinator.settle([badDelete('d10', 'y.txt')], blocked2)
    expect(coordinator.failureStop).toBeTruthy()
  } finally { vi.unstubAllEnvs() }
})

it('does not trigger failureStop when a same-batch corrected call succeeds alongside a blocked call', async () => {
  vi.stubEnv('MAX_CONSECUTIVE_FAILURES', '')
  try {
    const { ctx } = fixture()
    const coordinator = await ExecutionCoordinator.restore(ctx, 'advisory', false)
    const badDelete = (id: string, p: string) => ({
      call: { id, name: 'delete_file', args: { path: p, paths: ['other.txt'] } },
      messageId: 'msg',
    })
    const conflict = { success: false, status: 'failed' as const, output: 'delete_file 参数冲突：path 与 paths 不能同时传入' }
    for (let i = 1; i <= 8; i++) {
      await coordinator.settle([badDelete(`d${i}`, `a-${i}.txt`)], { results: [conflict] })
    }
    const fixed = { call: { id: 'fixed-same-batch', name: 'delete_file', args: { paths: ['other.txt'] } }, messageId: 'msg' }
    // One batch has two blocked calls + one corrected succeeding call that clears brokenTools.
    await coordinator.settle(
      [badDelete('b1', 'x.txt'), badDelete('b2', 'y.txt'), fixed],
      {
        results: [
          { success: false, status: 'failed', output: 'blocked', metadata: { governanceBlocked: true } },
          { success: false, status: 'failed', output: 'blocked', metadata: { governanceBlocked: true } },
          { success: true, status: 'succeeded', output: 'deleted' },
        ],
      },
    )
    expect(coordinator.failureStop).toBeUndefined()
    expect(coordinator.journal.failures.hasBrokenTools()).toBe(false)
  } finally { vi.unstubAllEnvs() }
})
