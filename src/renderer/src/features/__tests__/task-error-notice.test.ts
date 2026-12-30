import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { ErrorNotice, presentSessionError } from '../conversation/ErrorNotice'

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
