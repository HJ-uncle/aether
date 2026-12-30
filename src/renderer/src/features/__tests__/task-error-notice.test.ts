import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { ErrorNotice, presentSessionError } from '../conversation/ErrorNotice'
import { reducePayload } from '../../core/engine/chat-payload'
import { applyToolResult } from '../../core/engine/chat-history'
import { mergeContinuationAssistantSegments } from '../../core/engine/chat-timeline'
import type { ChatMessage } from '../../core/engine/useChat'

const error = 'Responses gateway failed (gateway_timeout): timed out'
const context = { status: 'failed', runId: 'root', stopReason: 'provider_error', error: { code: 'PROVIDER_ERROR', message: error } } as const
function render(props: Partial<ComponentProps<typeof ErrorNotice>> = {}): string {
  return renderToStaticMarkup(createElement(ErrorNotice, { error, context, compact: true, taskMode: true,
    onRetry: () => {}, retryLabel: '继续', onEdit: () => {}, ...props }))
}

test('task failure offers real recovery actions ahead of collapsed diagnostic text', () => {
  const html = render()
  expect(html).toContain('这次任务没能完成。')
  expect(html).toContain('模型网关请求超时，本次执行未完成。请稍后重试。')
  expect(html).toMatch(/btn--primary[^>]*>继续<\/button>.*>编辑后重试<\/button>.*<details>.*查看诊断详情/)
  expect(html).not.toContain('gateway_timeout')
  expect(render({ onRetry: undefined, onEdit: undefined })).not.toContain('<button')
  expect(render({ resolved: true })).toBe('')
  expect(presentSessionError(error, context).title).toBe('任务执行失败')
  const compact = render({ taskMode: false, retryInMenu: true })
  expect(compact).toContain('任务恢复更多操作')
  expect(compact).not.toContain('>继续</button>')
})

test('repeated failures prioritize editing, without losing receipt verification or pending state', () => {
  const props = { error: 'Tool failure or repetition limit exceeded',
    context: { runId: 'root', status: 'failed', stopReason: 'repeated_failure' } } as const
  const html = render(props)
  expect(html).toContain('避免重复执行')
  expect(html).toMatch(/btn--primary[^>]*>编辑后重试<\/button>.*>继续<\/button>/)
  const pending = render({ ...props, busy: true, busyLabel: '确认中' })
  expect(pending).toContain('确认中')
  expect(pending.match(/<button[^>]*disabled/g)).toHaveLength(2)
  const verify = render({ ...props, recoveryError: 'unknown receipt', retryLabel: '核对并继续' })
  expect(verify).toMatch(/btn--primary[^>]*>核对并继续<\/button>/)
  expect(verify).toContain('恢复结果暂未确认')
  expect(verify).not.toContain('unknown receipt')
})

test('a retry callback does not override inspection or pending interaction guards', () => {
  for (const status of ['waiting', 'blocked'] as const) {
    expect(render({ context: { status, runId: 'root' }, onEdit: undefined })).not.toContain('<button')
  }
  const refused = render({ context: { ...context, error: { code: 'DATA_INSPECTION_FAILED', message: 'inspection' } } })
  expect(refused).toContain('未通过内容审核')
  expect(refused).not.toContain('>继续</button>')
  expect(refused).toMatch(/btn--primary[^>]*>编辑后重试<\/button>/)
})

test('capacity retry exhaustion formats actual retry counts and falls back for legacy records', () => {
  expect(presentSessionError('capacity_exceeded', {
    status: 'failed', runId: 'root', stopReason: 'provider_error',
    error: { code: 'CAPACITY_RETRIES_EXHAUSTED', message: 'capacity_exceeded', retryAttempts: 5, maxRetries: 5 }
  }).summary).toBe('当前模型服务容量不足，已自动重试 5 次，请稍后重试或切换模型。')
  expect(presentSessionError('capacity_exceeded', {
    status: 'failed', runId: 'root', stopReason: 'provider_error',
    error: { code: 'CAPACITY_RETRIES_EXHAUSTED', message: 'capacity_exceeded', retryAttempts: 4, maxRetries: 5 }
  }).summary).toBe('当前模型服务容量不足，已自动重试 4 次，请稍后重试或切换模型。')
  expect(presentSessionError('capacity_exceeded', {
    status: 'failed', runId: 'root', stopReason: 'provider_error',
    error: { code: 'CAPACITY_RETRIES_EXHAUSTED', message: 'capacity_exceeded' }
  }).summary).toBe('当前模型服务容量不足，自动重试后仍未恢复，请稍后重试或切换模型。')
})

test('reducePayload handles paired and legacy capacityRetry control frames', () => {
  const base: ChatMessage = {
    id: 'm1', role: 'assistant', content: '', thinking: '', tools: [], items: [], status: 'streaming', createdAt: 0
  }
  const paired = reducePayload(base, { capacityRetry: { attempt: 4, maxAttempts: 5 } })
  expect(paired.capacityRetry).toBe(4)
  expect(paired.capacityRetryMax).toBe(5)
  const legacy = reducePayload(paired, { capacityRetry: 2 })
  expect(legacy.capacityRetry).toBe(2)
  expect(legacy.capacityRetryMax).toBeUndefined()
  const cleared = reducePayload(paired, { capacityRetry: 0 })
  expect(cleared.capacityRetry).toBeUndefined()
  expect(cleared.capacityRetryMax).toBeUndefined()
  const clearedObj = reducePayload(paired, { capacityRetry: { attempt: 0, maxAttempts: 5 } })
  expect(clearedObj.capacityRetry).toBeUndefined()
  expect(clearedObj.capacityRetryMax).toBeUndefined()
})

test('real model output clears a stale capacity retry banner after switching models', () => {
  const base: ChatMessage = {
    id: 'm1', role: 'assistant', content: '', thinking: '', tools: [], items: [], status: 'streaming', createdAt: 0
  }
  const retrying = reducePayload(base, { capacityRetry: { attempt: 1, maxAttempts: 3 } })
  expect(retrying.capacityRetry).toBe(1)
  // 换模型/备用模型回退后直接出正文或思考，没有显式清零帧
  for (const frame of [{ content: '继续执行' }, { thinking: '分析' },
    { toolStart: { id: 'c1', name: 'execute_cmd', args: '{}' } },
    { toolArgs: { id: 'c1', name: 'execute_cmd', args: '{"command"' } },
    { toolResult: { id: 'c1', name: 'execute_cmd', output: 'ok' } },
    { done: true } as never]) {
    const next = reducePayload(retrying, frame)
    expect(next.capacityRetry).toBeUndefined()
    expect(next.capacityRetryMax).toBeUndefined()
  }
  // 用量等控制帧不是恢复证据，退避期间保持提示
  const usageOnly = reducePayload(retrying, { usage: { promptTokens: 10 } })
  expect(usageOnly.capacityRetry).toBe(1)
  expect(usageOnly.capacityRetryMax).toBe(3)
  // 新一轮退避仍可重新展示
  const again = reducePayload(reducePayload(retrying, { content: 'ok' }), { capacityRetry: { attempt: 2, maxAttempts: 3 } })
  expect(again.capacityRetry).toBe(2)
})

test('late tool receipts and continuation merges drop the stale retry banner', () => {
  const tool = { id: 'c1', name: 'execute_cmd', args: '{}', result: '', state: 'running' as const }
  const retrying: ChatMessage = {
    id: 'a1', role: 'assistant', runId: 'run-1', attemptId: 'attempt-1', conversationId: 'turn-1',
    content: '', thinking: '', tools: [tool], items: [{ kind: 'tool', id: 'c1' }],
    status: 'streaming', createdAt: 0, capacityRetry: 1, capacityRetryMax: 3
  }
  // 迟到回执走 applyToolResult 旁路，也必须清掉残留退避提示
  const settled = applyToolResult([retrying], { id: 'c1', name: 'execute_cmd', output: 'ok', success: true }, 'run-1')
  expect(settled[0].capacityRetry).toBeUndefined()
  expect(settled[0].capacityRetryMax).toBeUndefined()
  // 换模型续跑合并新旧段：旧段的退避提示不能带进新 attempt
  const next: ChatMessage = {
    id: 'a2', role: 'assistant', runId: 'run-1', attemptId: 'attempt-2', conversationId: 'turn-1',
    content: '', thinking: '', tools: [], items: [], status: 'streaming', createdAt: 10
  }
  const merged = mergeContinuationAssistantSegments([retrying, next], {
    runId: 'run-1', turnId: 'turn-1', previousAttemptId: 'attempt-1', previousMessageId: 'a1',
    attemptId: 'attempt-2', messageId: 'a2'
  })
  expect(merged).toHaveLength(1)
  expect(merged[0].capacityRetry).toBeUndefined()
  expect(merged[0].capacityRetryMax).toBeUndefined()
})
