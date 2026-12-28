import { fileURLToPath } from 'node:url'
import { createSkillTools } from '../../../tools/skill/index.js'
import type { AgentContext } from '../../agent-context/index.js'
import { describe, expect, it } from 'vitest'
import { ConsecutiveFailureGuard, DEFAULT_MAX_DURATION_MS, DEFAULT_MAX_ITERATIONS, normalizeErrorFingerprint, ReadonlyLoopGuard, TurnBudgetReminder } from '../loop-guard.js'
import type { ToolResult } from '../../agent-context/types.js'
import { sanitizeGeminiMessages } from '../../llm-adapter/openai.js'

describe('ReadonlyLoopGuard & turn budget defaults', () => {
  it('provides unbounded default turn limits for 7x24 execution', () => {
    expect(DEFAULT_MAX_ITERATIONS).toBe(Number.POSITIVE_INFINITY)
    expect(DEFAULT_MAX_DURATION_MS).toBe(Number.POSITIVE_INFINITY)
  })

  it('warns once when repeatedly reading the same files without progress', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 4 })
    // First read establishes baseline; next 3 identical reads reach stagnantStreak = 3.
    for (let i = 0; i < 4; i++) {
      expect(guard.recordIteration([{ name: 'read_file', args: { path: 'src/Composer.tsx' } }]).action).toBe('ok')
    }
    const warn = guard.recordIteration([{ name: 'read_file', args: { path: 'src/Composer.tsx' } }])
    expect(warn.action).toBe('warn')
    expect(guard.recordIteration([{ name: 'read_file', args: { path: 'src/Composer.tsx' } }]).action).toBe('ok')
    const broken = guard.recordIteration([{ name: 'read_file', args: { path: 'src/Composer.tsx' } }])
    expect(broken.action).toBe('ok')
  })

  it('does not false-positive when deep readonly exploration revisits a file alongside new targets', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 4 })
    for (let i = 0; i < 20; i++) {
      const status = guard.recordIteration([
        { name: 'read_file', args: { files: [{ path: 'src/shared.ts' }, { path: `src/module-${i}.ts` }] } },
      ])
      expect(status.action).toBe('ok')
    }
  })

  it('resets streak when a mutating or execution tool runs', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 4 })
    for (let i = 0; i < 3; i++) {
      guard.recordIteration([{ name: 'read_file', args: { path: 'src/Composer.tsx' } }])
    }
    expect(guard.recordIteration([{ name: 'edit_file', args: { path: 'src/Composer.tsx' } }]).action).toBe('ok')
    for (let i = 0; i < 3; i++) {
      expect(guard.recordIteration([{ name: 'read_file', args: { path: 'src/Composer.tsx' } }]).action).toBe('ok')
    }
  })

  it('does not trigger on normal exploration of distinct files', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 4 })
    for (let i = 0; i < 10; i++) {
      expect(guard.recordIteration([{ name: 'read_file', args: { path: `src/file-${i}.ts` } }]).action).toBe('ok')
    }
  })

  it('monitors get_skill and list_skills as read-only exploration tools', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 3 })
    expect(guard.recordIteration([{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: '' } }]).action).toBe('ok')
    expect(guard.recordIteration([{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: '' } }]).action).toBe('ok')
    expect(guard.recordIteration([{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: '' } }]).action).toBe('ok')
    expect(guard.recordIteration([{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: '' } }]).action).toBe('warn')
    expect(guard.recordIteration([{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: '' } }]).action).toBe('ok')
    expect(guard.recordIteration([{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: '' } }]).action).toBe('ok')
  })

  it('does not count distinct line ranges of the same file as repeats', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 4 })
    for (let i = 0; i < 15; i++) {
      const start = i * 100 + 1
      const end = start + 99
      expect(
        guard.recordIteration(
          [{ name: 'read_file', args: { path: 'src/Composer.tsx', start_line: start, end_line: end } }],
          [makeResult('succeeded', `chunk-${i}`)],
        ).action,
      ).toBe('ok')
    }
  })

  it('resets repeat count when the same read target returns changed content', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 3 })
    for (let i = 0; i < 8; i++) {
      expect(
        guard.recordIteration(
          [{ name: 'read_file', args: { path: 'src/Composer.tsx', start_line: 1, end_line: 100 } }],
          [makeResult('succeeded', `version-${i}`)],
        ).action,
      ).toBe('ok')
    }
  })

  it('still warns once when the exact same range returns identical output repeatedly', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 3 })
    const call = [{ name: 'read_file', args: { path: 'src/Composer.tsx', start_line: 1, end_line: 100 } }]
    const same = [makeResult('succeeded', 'unchanged-body')]
    expect(guard.recordIteration(call, same).action).toBe('ok')
    expect(guard.recordIteration(call, same).action).toBe('ok')
    expect(guard.recordIteration(call, same).action).toBe('ok')
    expect(guard.recordIteration(call, same).action).toBe('warn')
    expect(guard.recordIteration(call, same).action).toBe('ok')
    expect(guard.recordIteration(call, same).action).toBe('ok')
  })
})

describe('invalid skill retry guard', () => {
  const fail = (guard: ConsecutiveFailureGuard, name: string, candidate = 'aether-office') =>
    guard.recordBatch([{ name: 'get_skill', args: { name } }], [{
      ...makeResult('failed', `bad argument ${name}`), output: `INVALID_SKILL_NAME: ${candidate}\n${name}`,
    }]).action

  it('groups real get_skill variants and accepts the exact name after three misses', async () => {
    const guard = new ConsecutiveFailureGuard()
    const exact = 'ui-ux-pro-max'
    const [, tool] = createSkillTools([{ name: exact, description: 'fixture', enabled: true, order: 0,
      skillMdPath: fileURLToPath(new URL('../../../../AGENTS.md', import.meta.url)) }])
    const run = async (name: string) => {
      const result = await tool.execute({ name }, {} as AgentContext)
      expect(result.success).toBe(name === exact)
      if (!result.success) expect(result.output.split('\n')[0]).toBe(`INVALID_SKILL_NAME: ${exact}`)
      return guard.recordBatch([{ name: tool.name, args: { name } }], [{
        ...result, status: result.success ? 'succeeded' : 'failed', durationMs: 1,
      }])
    }
    expect((await run('ui-ux-pro-max independent')).action).toBe('ok')
    expect(await run('ui-ux-pro-max under')).toMatchObject({ action: 'warn', streak: 2 })
    expect(await run('ui-ux-pro-max-ui')).toMatchObject({ action: 'warn', streak: 3 })
    expect((await run(exact)).action).toBe('ok')
    expect((await run('ui-ux-pro-max-ui')).action).toBe('ok')
  })

  it('allows correction, unrelated progress and another candidate', () => {
    const guard = new ConsecutiveFailureGuard()
    for (const name of ['get_skill', 'read_file']) {
      expect(fail(guard, 'bad')).toBe('ok')
      expect(fail(guard, 'bad2')).toBe('warn')
      expect(guard.recordBatch([{ name, args: { name: 'aether-office' } }], [makeResult('succeeded')]).action).toBe('ok')
    }
    expect(fail(guard, 'bad3')).toBe('ok')
    expect(fail(guard, 'bad4', '?')).toBe('ok')
  })
})

function makeResult(status: 'succeeded' | 'failed', error?: string): ToolResult {
  return {
    success: status === 'succeeded',
    status,
    output: error ?? '',
    error,
    durationMs: 1,
  }
}

describe('ConsecutiveFailureGuard', () => {
  it('warns at 4 consecutive deterministic failures without stopping at 8 even when arguments vary', () => {
    const guard = new ConsecutiveFailureGuard()
    for (let i = 1; i <= 3; i++) {
      const status = guard.recordBatch(
        [{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: `references/guess-${i}.md` } }],
        [makeResult('failed', 'SKILL_RESOURCE_UNAVAILABLE')],
      )
      expect(status.action).toBe('ok')
    }
    const warn = guard.recordBatch(
      [{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: 'references/guess-4.md' } }],
      [makeResult('failed', 'SKILL_RESOURCE_UNAVAILABLE')],
    )
    expect(warn.action).toBe('warn')

    for (let i = 5; i <= 7; i++) {
      const status = guard.recordBatch(
        [{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: `references/guess-${i}.md` } }],
        [makeResult('failed', 'SKILL_RESOURCE_UNAVAILABLE')],
      )
      expect(status.action).toBe('ok')
    }
    const brk = guard.recordBatch(
      [{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: 'references/guess-8.md' } }],
      [makeResult('failed', 'SKILL_RESOURCE_UNAVAILABLE')],
    )
    expect(brk.action).toBe('ok')
  })

  it('keeps per-tool failure streak across unrelated successful tool calls and resets when the same tool succeeds', () => {
    const guard = new ConsecutiveFailureGuard()
    for (let i = 0; i < 3; i++) {
      guard.recordBatch([{ name: 'get_skill', args: {} }], [makeResult('failed', 'SKILL_RESOURCE_UNAVAILABLE')])
    }
    guard.recordBatch([{ name: 'read_file', args: {} }], [makeResult('succeeded')])
    const warn = guard.recordBatch([{ name: 'get_skill', args: {} }], [makeResult('failed', 'SKILL_RESOURCE_UNAVAILABLE')])
    expect(warn.action).toBe('warn')

    guard.recordBatch([{ name: 'get_skill', args: {} }], [makeResult('succeeded')])
    const afterReset = guard.recordBatch([{ name: 'get_skill', args: {} }], [makeResult('failed', 'SKILL_RESOURCE_UNAVAILABLE')])
    expect(afterReset.action).toBe('ok')
  })

  it('ignores transient failures', () => {
    const guard = new ConsecutiveFailureGuard()
    for (let i = 0; i < 10; i++) {
      const status = guard.recordBatch(
        [{ name: 'web_fetch', args: {} }],
        [makeResult('failed', 'ETIMEDOUT: request timed out')],
      )
      expect(status.action).toBe('ok')
    }
  })
})

describe('sanitizeGeminiMessages', () => {
  it('drops empty assistant/system messages without tool_calls and fills empty user/tool messages', () => {
    const cleaned = sanitizeGeminiMessages([
      { role: 'system', content: '   ' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '' },
      { role: 'user', content: '' },
    ])
    expect(cleaned).toHaveLength(4)
    expect(cleaned[0]).toEqual({ role: 'user', content: 'hi' })
    expect(cleaned[1].role).toBe('assistant')
    expect((cleaned[1] as any).tool_calls).toHaveLength(1)
    expect(cleaned[2]).toEqual({ role: 'tool', tool_call_id: 'c1', content: '(empty)' })
    expect(cleaned[3]).toEqual({ role: 'user', content: '(empty)' })
  })
})

describe('TurnBudgetReminder', () => {
  it('emits one-shot reminders at 50% and 80% without repeating', () => {
    const reminder = new TurnBudgetReminder()
    expect(reminder.check({ iteration: 2, maxIterations: 10, elapsedMs: 1000, maxDurationMs: 600_000 })).toBeUndefined()
    const half = reminder.check({ iteration: 5, maxIterations: 10, elapsedMs: 1000, maxDurationMs: 600_000 })
    expect(half).toContain('50% used')
    expect(reminder.check({ iteration: 6, maxIterations: 10, elapsedMs: 1000, maxDurationMs: 600_000 })).toBeUndefined()
    const high = reminder.check({ iteration: 8, maxIterations: 10, elapsedMs: 1000, maxDurationMs: 600_000 })
    expect(high).toContain('80% used')
    expect(reminder.check({ iteration: 9, maxIterations: 10, elapsedMs: 1000, maxDurationMs: 600_000 })).toBeUndefined()
  })

  it('does not trigger when both step and duration limits are unbounded', () => {
    const reminder = new TurnBudgetReminder()
    expect(reminder.check({ iteration: 500, maxIterations: Number.POSITIVE_INFINITY, elapsedMs: 999_999, maxDurationMs: Number.POSITIVE_INFINITY })).toBeUndefined()
  })
})

describe('normalizeErrorFingerprint & fingerprint-aware ConsecutiveFailureGuard', () => {
  const fail = (error: string): ToolResult => ({ success: false, status: 'failed', output: '', error })

  it('excludes cancellations and strips dynamic noise while keeping target scope for file/cmd tools', () => {
    expect(normalizeErrorFingerprint({ name: 'read_file', args: { path: 'a.ts' } }, fail('AbortError: cancelled'))).toBeNull()
    const fp1 = normalizeErrorFingerprint({ name: 'subagent_send' }, fail('Provide recipientParticipantId at 2026-12-16T10:00:01Z (120ms)'))
    const fp2 = normalizeErrorFingerprint({ name: 'subagent_send' }, fail('Provide recipientParticipantId at 2026-12-16T10:00:09Z (450ms)'))
    expect(fp1).toBe(fp2)
    const fileA = normalizeErrorFingerprint({ name: 'read_file', args: { path: 'src/a.ts' } }, fail('ENOENT'))
    const fileB = normalizeErrorFingerprint({ name: 'read_file', args: { path: 'src/b.ts' } }, fail('ENOENT'))
    expect(fileA).not.toBe(fileB)
  })

  it('does not trip early when exploring different files/errors, and never stops on repeated failures', () => {
    const guard = new ConsecutiveFailureGuard()
    // 10 different file reads failing with ENOENT -> normal exploration, should not break
    for (let i = 1; i <= 10; i++) {
      const status = guard.recordBatch(
        [{ name: 'read_file', args: { path: `src/f${i}.ts` } }],
        [fail('ENOENT: file not found')],
      )
      expect(status.action).not.toBe('break')
    }
    // 5 more different failures remain advisory
    let lastStatus = guard.recordBatch([{ name: 'read_file', args: { path: 'src/f11.ts' } }], [fail('ENOENT')])
    for (let i = 12; i <= 15; i++) {
      lastStatus = guard.recordBatch([{ name: 'read_file', args: { path: `src/f${i}.ts` } }], [fail('ENOENT')])
    }
    expect(lastStatus.action).toBe('ok')

    // Same tool + same deterministic parameter error: warns at 4, hard-breaks at 8
    guard.reset()
    for (let i = 1; i <= 3; i++) {
      expect(guard.recordBatch([{ name: 'subagent_send', args: { message: 'hi' } }], [fail('Provide recipientParticipantId')]).action).toBe('ok')
    }
    expect(guard.recordBatch([{ name: 'subagent_send', args: { message: 'hi' } }], [fail('Provide recipientParticipantId')]).action).toBe('warn')
    for (let i = 5; i <= 7; i++) {
      expect(guard.recordBatch([{ name: 'subagent_send', args: { message: 'hi' } }], [fail('Provide recipientParticipantId')]).action).toBe('ok')
    }
    const broken = guard.recordBatch([{ name: 'subagent_send', args: { message: 'hi' } }], [fail('Provide recipientParticipantId')])
    expect(broken.action).toBe('break')
    expect(guard.blockReason({ name: 'subagent_send', args: { message: 'hi' } })).toContain('硬熔断')
    // Fixing the argument shape is allowed through and resets the breaker on success.
    expect(guard.blockReason({ name: 'subagent_send', args: { runId: 'r1', message: 'hi' } })).toBeUndefined()
    expect(guard.recordBatch([{ name: 'subagent_send', args: { runId: 'r1', message: 'hi' } }], [{ success: true, status: 'succeeded', output: 'ok' }]).action).toBe('ok')
    expect(guard.blockReason({ name: 'subagent_send', args: { message: 'hi' } })).toBeUndefined()
  })

  it('hard-breaks repeated deterministic parameter conflicts even when target path mutates or unrelated tools succeed', () => {
    const guard = new ConsecutiveFailureGuard()
    const conflict: ToolResult = {
      success: false,
      status: 'failed',
      output: 'delete_file 参数冲突：path 与 paths 不能同时传入',
    }
    for (let i = 1; i <= 7; i++) {
      const status = guard.recordBatch(
        [{ name: 'delete_file', args: { path: `measure-${i}.ts`, paths: ['measure.ts'] } }],
        [conflict],
      )
      expect(status.action).toBe(i === 4 ? 'warn' : 'ok')
      // Interleaved unrelated successful tool calls must not reset per-tool parameter failure streak.
      guard.recordBatch([{ name: 'grep', args: { pattern: 'x' } }], [{ success: true, status: 'succeeded', output: 'hit' }])
    }
    const broken = guard.recordBatch(
      [{ name: 'delete_file', args: { path: '', paths: ['measure.ts'] } }],
      [conflict],
    )
    expect(broken).toMatchObject({ action: 'break', toolName: 'delete_file', streak: 8 })
    expect(guard.blockReason({ name: 'delete_file', args: { path: 'other.ts', paths: ['measure.ts'] } })).toContain('硬熔断')
    expect(guard.blockReason({ name: 'delete_file', args: { paths: ['measure.ts'] } })).toBeUndefined()

    // Checkpoint round-trip preserves the circuit-breaker without leaking raw names or arguments.
    const restored = new ConsecutiveFailureGuard()
    restored.restore(JSON.parse(JSON.stringify(guard.checkpoint())))
    expect(restored.blockReason({ name: 'delete_file', args: { path: 'any.ts', paths: ['measure.ts'] } })).toContain('硬熔断')
    expect(restored.blockReason({ name: 'delete_file', args: { paths: ['measure.ts'] } })).toBeUndefined()
  })

  it('preserves perToolShape across mid-streak checkpoint restore so corrected args remain unblocked', () => {
    const conflict: ToolResult = {
      success: false,
      status: 'failed',
      output: 'delete_file 参数冲突：path 与 paths 不能同时传入',
    }
    const guard = new ConsecutiveFailureGuard()
    for (let i = 1; i <= 5; i++) {
      guard.recordBatch([{ name: 'delete_file', args: { path: `p${i}.ts`, paths: ['a.ts'] } }], [conflict])
    }
    const restored = new ConsecutiveFailureGuard()
    restored.restore(JSON.parse(JSON.stringify(guard.checkpoint())))
    for (let i = 6; i <= 7; i++) {
      expect(restored.recordBatch([{ name: 'delete_file', args: { path: `p${i}.ts`, paths: ['a.ts'] } }], [conflict]).action).toBe('ok')
    }
    const broken = restored.recordBatch([{ name: 'delete_file', args: { path: 'p8.ts', paths: ['a.ts'] } }], [conflict])
    expect(broken.action).toBe('break')
    expect(restored.blockReason({ name: 'delete_file', args: { path: 'p9.ts', paths: ['a.ts'] } })).toContain('硬熔断')
    expect(restored.blockReason({ name: 'delete_file', args: { paths: ['a.ts'] } })).toBeUndefined()
  })

  it('does not misclassify errors containing 1500ms, port 5173, or :523: as transient HTTP 5xx failures', () => {
    const guard = new ConsecutiveFailureGuard({ warningThreshold: 2, breakThreshold: 3 })
    const errWithDigits: ToolResult = {
      success: false,
      status: 'failed',
      output: '参数无效：at foo.ts:523:4 (max <= 1500ms, port 5173)',
    }
    expect(guard.recordBatch([{ name: 'custom_tool', args: { bad: 1 } }], [errWithDigits]).action).toBe('ok')
    expect(guard.recordBatch([{ name: 'custom_tool', args: { bad: 1 } }], [errWithDigits]).action).toBe('warn')
    expect(guard.recordBatch([{ name: 'custom_tool', args: { bad: 1 } }], [errWithDigits]).action).toBe('break')
  })
})
