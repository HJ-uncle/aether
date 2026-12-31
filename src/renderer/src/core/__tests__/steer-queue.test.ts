import { afterEach, expect, test, vi } from 'vitest'

const { requestMock } = vi.hoisted(() => ({
  requestMock: vi.fn()
}))

vi.mock('../engine/client', () => ({
  request: requestMock
}))

import {
  acknowledgeSteer,
  clearSessionSteers,
  getPendingSteers,
  sendSteer,
  settleSessionSteers,
  subscribeSteerQueue
} from '../engine/steer-queue'

function acceptSteer({ body }: { body: { clientMessageId: string; expectedRunId: string } }) {
  return { ok: true, code: 200, message: 'ok', data: { queued: true, runId: body.expectedRunId, clientMessageId: body.clientMessageId } }
}

afterEach(() => {
  requestMock.mockReset()
  clearSessionSteers('child-session-1')
})

test('getPendingSteers returns a reference-stable empty snapshot for empty or missing session ids', () => {
  const empty = getPendingSteers('')
  expect(empty).toEqual([])
  expect(getPendingSteers('')).toBe(empty)
  expect(getPendingSteers(undefined)).toBe(empty)
  expect(getPendingSteers(null)).toBe(empty)
  expect(getPendingSteers('unknown-session')).toBe(empty)
})

test('getPendingSteers keeps snapshot identity stable between mutations and returns to empty constant when cleared', async () => {
  requestMock.mockImplementation(acceptSteer)
  const empty = getPendingSteers('')
  const notifications: number[] = []
  const unsubscribe = subscribeSteerQueue(() => notifications.push(Date.now()))

  try {
    const result = await sendSteer({
      sessionId: 'child-session-1',
      runId: 'run-1',
      message: '继续检查'
    })
    expect(result.outcome).toBe('queued')
    expect(notifications).toHaveLength(1)

    const queued = getPendingSteers('child-session-1')
    expect(queued).toHaveLength(1)
    expect(getPendingSteers('child-session-1')).toBe(queued)
    expect(getPendingSteers('')).toBe(empty)

    if (result.outcome === 'queued') {
      acknowledgeSteer('child-session-1', result.clientMessageId)
    }
    expect(notifications).toHaveLength(2)
    expect(getPendingSteers('child-session-1')).toBe(empty)
    expect(getPendingSteers('child-session-1')).toBe(getPendingSteers(''))
  } finally {
    unsubscribe()
  }
})

const steer = { sessionId: 'child-session-1', runId: 'run-1', message: '继续检查' }

test.each([
  [{ code: 404, data: { code: 'NO_ACTIVE_RUN' } }, 'not_active', '本轮已结束'],
  [{ code: 404, message: 'NO_ACTIVE_RUN' }, 'not_active', '本轮已结束'],
  [{ code: 409, data: { code: 'RUN_MISMATCH' } }, 'failed', '任务轮次已变化'],
  [{ code: 409, message: 'RUN_MISMATCH' }, 'failed', '任务轮次已变化'],
  [{ code: 404, message: 'Route missing' }, 'failed', '检查任务状态'],
  [{ code: 409, message: 'Conflict' }, 'failed', '原文已保留'],
  [{ code: 409, localFailure: 'remote_unsupported' }, 'failed', '不支持运行中补充'],
  [{ code: 409, localFailure: 'target_changed' }, 'failed', '连接已变化'],
  [{ code: 408 }, 'failed', '暂未确认'],
  [{ code: 503 }, 'failed', '暂未确认'],
  [{ ok: true, code: 200, data: { queued: true, clientMessageId: 'other' } }, 'failed', '暂未确认']
] as const)('only explicit run errors describe task state: %j', async (response, outcome, hint) => {
  requestMock.mockResolvedValue(response)
  expect(await sendSteer(steer)).toMatchObject({ outcome, error: expect.stringContaining(hint) })
  expect(getPendingSteers(steer.sessionId)).toHaveLength(0)
  expect(requestMock).toHaveBeenCalledTimes(1)
})

test('a committed stream row wins over a late reply and is not inserted twice', async () => {
  const deferred = Promise.withResolvers<ReturnType<typeof acceptSteer>>()
  requestMock.mockReturnValueOnce(deferred.promise)
  const sent = sendSteer({ ...steer, origin: 'composer' })
  const [entry] = getPendingSteers(steer.sessionId)
  expect(entry.state).toBe('sending')
  acknowledgeSteer(entry.sessionId, entry.clientMessageId, entry.runId)
  deferred.resolve(acceptSteer(requestMock.mock.calls[0][0]))
  expect((await sent).outcome).toBe('queued')
  expect(getPendingSteers(steer.sessionId)).toHaveLength(0)
})

test('equal text creates separate requests; only an explicit rate-limit retry reuses a receipt', async () => {
  const input = { ...steer, origin: 'composer' as const }
  requestMock.mockResolvedValueOnce({ code: 429 }).mockImplementation(acceptSteer)
  await sendSteer(input)
  const [first] = getPendingSteers(input.sessionId)
  expect(first).toMatchObject({ state: 'failed', retryable: true })
  await sendSteer(input)
  const second = getPendingSteers(input.sessionId)[1]
  expect(second.clientMessageId).not.toBe(first.clientMessageId)
  await sendSteer({ ...input, retryId: first.clientMessageId })
  expect(getPendingSteers(input.sessionId)).toMatchObject([{ clientMessageId: first.clientMessageId, state: 'queued' }, second])
  settleSessionSteers(input.sessionId, 'other')
  expect(getPendingSteers(input.sessionId)[0].state).toBe('queued')
  settleSessionSteers(input.sessionId, input.runId)
  expect(getPendingSteers(input.sessionId).map(row => row.state)).toEqual(['unconfirmed', 'unconfirmed'])
  expect((await sendSteer({ ...input, retryId: first.clientMessageId })).outcome).toBe('failed')
  expect(requestMock).toHaveBeenCalledTimes(3)
})

test('a dropped response clears only its own pending entry and does not retry', async () => {
  requestMock.mockImplementationOnce(acceptSteer).mockRejectedValueOnce(new Error('IPC error'))
  const first = await sendSteer(steer)
  expect(await sendSteer(steer)).toMatchObject({ outcome: 'failed', error: expect.stringContaining('暂未确认') })
  expect(requestMock).toHaveBeenCalledTimes(2)
  expect(getPendingSteers(steer.sessionId)).toMatchObject([{ clientMessageId: first.outcome === 'queued' && first.clientMessageId }])
})

test('sendSteer serializes attachments using workspace path as name and filename as displayName', async () => {
  requestMock.mockImplementation(acceptSteer)

  const result = await sendSteer({
    sessionId: 'child-session-1',
    runId: 'run-1',
    message: '这里的数字可以去掉',
    attachments: [{
      path: '.ae/attachments/image-123.png',
      name: 'image.png',
      type: 'image/png',
      size: 2048,
      attachmentId: 'att-1',
      referenceLabel: '图1'
    }]
  })

  expect(result.outcome).toBe('queued')
  expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({
    method: 'POST',
    path: '/sessions/child-session-1/steer',
    body: expect.objectContaining({
      attachments: [{
        name: '.ae/attachments/image-123.png',
        type: 'image/png',
        displayName: 'image.png',
        size: 2048,
        attachmentId: 'att-1',
        referenceLabel: '图1'
      }]
    })
  }))
})
