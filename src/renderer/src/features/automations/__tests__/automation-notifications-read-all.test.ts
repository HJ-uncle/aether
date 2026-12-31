import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CronNotification } from '@shared/automation'

const requestMock = vi.fn()
const requestOrThrowMock = vi.fn()
let engineSource = 1

vi.mock('@renderer/core/engine/client', () => ({
  request: (...args: unknown[]) => requestMock(...args),
  requestOrThrow: (...args: unknown[]) => requestOrThrowMock(...args)
}))
vi.mock('@renderer/core/engine/source', () => ({
  getEngineSource: () => engineSource,
  assertEngineSource: (expected: number) => {
    if (expected !== engineSource) throw new Error('engine source changed')
  }
}))

import { markAllAutomationNotificationsRead } from '../automation-client'
import { validateAutomationNotificationsReadAll } from '../automation-response'

function makeNotification(id: string, readAt?: number): CronNotification {
  return {
    id,
    tenantId: 'default',
    runId: `run-${id}`,
    eventKey: 'terminal',
    createdAt: 1700000000000,
    ...(readAt !== undefined ? { readAt } : {}),
    payload: {
      jobId: 'job-1',
      jobName: '测试任务',
      status: 'succeeded',
      sessionId: 'sess-1'
    }
  }
}

describe('markAllAutomationNotificationsRead', () => {
  beforeEach(() => {
    requestMock.mockReset()
    requestOrThrowMock.mockReset()
    engineSource = 1
  })

  it('validates read-all response payload', () => {
    expect(validateAutomationNotificationsReadAll({ updatedCount: 5, unreadCount: 0, readAt: 1700000001000 })).toEqual({
      updatedCount: 5,
      unreadCount: 0,
      readAt: 1700000001000
    })
    expect(() => validateAutomationNotificationsReadAll({ updatedCount: -1, unreadCount: 0, readAt: 1 })).toThrow()
  })

  it('uses POST /cron/notifications/read-all directly when supported', async () => {
    requestMock.mockResolvedValueOnce({
      ok: true,
      data: { updatedCount: 23, unreadCount: 0, readAt: 1700000009000 }
    })
    const result = await markAllAutomationNotificationsRead()
    expect(requestMock).toHaveBeenCalledWith({ method: 'POST', path: '/cron/notifications/read-all', body: {} })
    expect(requestOrThrowMock).not.toHaveBeenCalled()
    expect(result).toEqual({ updatedCount: 23, unreadCount: 0, readAt: 1700000009000 })
  })

  it('falls back to paging unread notifications and marking them individually on 404', async () => {
    requestMock.mockResolvedValueOnce({ ok: false, code: 404, message: 'Not found' })
    requestOrThrowMock
      .mockResolvedValueOnce({ items: [makeNotification('n1'), makeNotification('n2')], nextCursor: 'c1', unreadCount: 3 })
      .mockResolvedValueOnce(makeNotification('n1', 1700000002000))
      .mockResolvedValueOnce(makeNotification('n2', 1700000003000))
      .mockResolvedValueOnce({ items: [makeNotification('n3')], nextCursor: null, unreadCount: 1 })
      .mockResolvedValueOnce(makeNotification('n3', 1700000004000))

    const result = await markAllAutomationNotificationsRead()
    expect(result).toEqual({ updatedCount: 3, unreadCount: 0, readAt: 1700000004000 })
    expect(requestOrThrowMock).toHaveBeenNthCalledWith(1, {
      method: 'GET',
      path: '/cron/notifications',
      query: { limit: 100, unreadOnly: 'true' }
    })
    expect(requestOrThrowMock).toHaveBeenNthCalledWith(2, {
      method: 'POST',
      path: '/cron/notifications/n1/read',
      body: {}
    })
    expect(requestOrThrowMock).toHaveBeenNthCalledWith(5, {
      method: 'POST',
      path: '/cron/notifications/n3/read',
      body: {}
    })
  })

  it('stops fallback loop if server keeps returning already-seen ids', async () => {
    requestMock.mockResolvedValueOnce({ ok: false, code: 40400, message: 'Not found' })
    requestOrThrowMock
      .mockResolvedValueOnce({ items: [makeNotification('n1')], nextCursor: 'c1', unreadCount: 2 })
      .mockResolvedValueOnce(makeNotification('n1', 1700000002000))
      .mockResolvedValueOnce({ items: [makeNotification('n1')], nextCursor: 'c1', unreadCount: 2 })

    const result = await markAllAutomationNotificationsRead()
    expect(result).toEqual({ updatedCount: 1, unreadCount: 2, readAt: 1700000002000 })
    expect(requestOrThrowMock).toHaveBeenCalledTimes(3)
  })

  it('throws non-404 errors without falling back', async () => {
    requestMock.mockResolvedValueOnce({ ok: false, code: 500, message: '服务器错误' })
    await expect(markAllAutomationNotificationsRead()).rejects.toThrow('服务器错误')
    expect(requestOrThrowMock).not.toHaveBeenCalled()
  })
})
