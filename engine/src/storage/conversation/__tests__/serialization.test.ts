import { expect, it } from 'vitest'
import {
  HISTORY_LOCK_SLOW_WAIT_MS,
  observeSlowHistoryLockWaits,
  serializeConversationHistory,
  withSessionHistoryLock,
  withSessionHistoryLocks,
  type HistoryLockWaitEvent,
} from '../serialization.js'
import { createConversationHistory, routeConversationHistory } from '../factory.js'
import type { ConversationHistory } from '../../../core/agent-context/types.js'

function gate() {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  return { pending, release }
}

it('serializes the same session across instances without blocking unrelated sessions', async () => {
  const events: string[] = [], blocker = gate()
  const backend = () => serializeConversationHistory({
    async getFullHistory({ sessionId }: { sessionId: string }) { events.push(sessionId); return [] },
    async getMessageById(id: string) { return id === 'id-a' ? { id, sessionId: 'a', role: 'user', content: '' } : null },
    async deleteMessage() { events.push('delete-a') },
  } as unknown as ConversationHistory)
  const tenantId = 'queue', a = backend(), b = backend()
  const first = withSessionHistoryLock(tenantId, 'a', () => blocker.pending)
  const same = a.getFullHistory({ tenantId, sessionId: 'a' })
  const delA = b.deleteMessage('id-a', tenantId)
  // Unrelated sessions proceed immediately even while session 'a' holds its lock.
  await b.getFullHistory({ tenantId, sessionId: 'b' })
  await a.getFullHistory({ tenantId, sessionId: 'c' })
  expect(events).toEqual(['b', 'c'])
  blocker.release()
  await Promise.all([first, same, delA])
  expect(events).toEqual(['b', 'c', 'a', 'delete-a'])
})

it('acquires multi-session locks in sorted order without deadlocking and allows unrelated sessions through', async () => {
  const order: string[] = []
  const blocker = gate()
  const holder = withSessionHistoryLocks('multi', ['z', 'a', 'a'], async () => {
    order.push('holder')
    await blocker.pending
  })
  const waiter = withSessionHistoryLocks('multi', ['a', 'z'], async () => {
    order.push('waiter')
  })
  await withSessionHistoryLock('multi', 'm', async () => {
    order.push('unrelated')
  })
  expect(order).toEqual(['holder', 'unrelated'])
  blocker.release()
  await Promise.all([holder, waiter])
  expect(order).toEqual(['holder', 'unrelated', 'waiter'])
})

it('reenters covered scopes, rejects switching or expanding locks and releases on failure', async () => {
  const noop = async () => {}
  await withSessionHistoryLocks('nested', ['b', 'a'], () => withSessionHistoryLock('nested', 'a', noop))
  await withSessionHistoryLock('nested', 'a', async () => {
    await withSessionHistoryLock('nested', 'a', noop)
    await expect(withSessionHistoryLocks('nested', ['a', 'b'], noop)).rejects.toThrow(/switch|expand/)
    await expect(withSessionHistoryLock('nested', 'b', noop)).rejects.toThrow(/switch|expand/)
  })
  await expect(withSessionHistoryLock('nested', 'a', async () => { throw new Error('failed') })).rejects.toThrow('failed')
  await withSessionHistoryLock('nested', 'a', noop)
})

it('bypasses session history locks for getDisplayRevision and read-only lookups', async () => {
  const blocker = gate()
  const tenantId = 'rev-tenant'
  const backend = serializeConversationHistory({
    async getDisplayRevision() { return 'rev-ok' },
    async listSessions() { return ['busy-session'] },
    async getMessageById() { return null },
  } as unknown as ConversationHistory)
  const holder = withSessionHistoryLock(tenantId, 'busy-session', () => blocker.pending, { label: 'test.holder' })
  try {
    expect(await backend.getDisplayRevision!({ tenantId, sessionId: 'busy-session' })).toBe('rev-ok')
    expect(await backend.listSessions(tenantId)).toEqual(['busy-session'])
    expect(await backend.getMessageById('missing', tenantId)).toBeNull()
  } finally {
    blocker.release()
    await holder
  }
})

it('shares a route history per server without warming standalone factories', () => {
  const server = {}, history = routeConversationHistory(server)
  expect(routeConversationHistory(server)).toBe(history)
  expect(routeConversationHistory({})).not.toBe(history)
  expect(createConversationHistory()).not.toBe(history)
  expect(createConversationHistory()).not.toBe(createConversationHistory())
})

it('reports slow session history lock waits with fixed labels and without tenant or session IDs', async () => {
  const events: HistoryLockWaitEvent[] = []
  const dispose = observeSlowHistoryLockWaits(event => events.push(event))
  const blocker = gate()
  try {
    const tenantId = 'secret-tenant-id'
    const holder = withSessionHistoryLock(tenantId, 'secret-session-id', () => blocker.pending, { label: 'test.holder' })
    const waiter = withSessionHistoryLock(tenantId, 'secret-session-id', async () => {}, { label: 'chat-snapshot' })
    await new Promise(resolve => setTimeout(resolve, HISTORY_LOCK_SLOW_WAIT_MS + 35))
    blocker.release()
    await Promise.all([holder, waiter])
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      scope: 'session',
      label: 'chat-snapshot',
      holderTag: 'test.holder',
    })
    expect(events[0].waitMs).toBeGreaterThanOrEqual(HISTORY_LOCK_SLOW_WAIT_MS)
    expect(JSON.stringify(events[0])).not.toContain('secret-tenant-id')
    expect(JSON.stringify(events[0])).not.toContain('secret-session-id')
  } finally {
    blocker.release()
    dispose()
  }
})

it('locks scoped updateMessageContent/getByConversationId directly and forwards resolved sessionId on legacy ID-only mutations', async () => {
  const lookups: string[] = []
  const deleteArgs: unknown[][] = []
  const updateArgs: unknown[][] = []
  const getByConvArgs: unknown[][] = []
  const backend = serializeConversationHistory({
    async getMessageById(id: string) {
      lookups.push(id)
      return { id, sessionId: 'resolved-sess', role: 'user', content: '' }
    },
    async deleteMessage(...args: unknown[]) { deleteArgs.push(args) },
    async updateMessageContent(...args: unknown[]) { updateArgs.push(args) },
    async getByConversationId(...args: unknown[]) { getByConvArgs.push(args); return [] },
  } as unknown as ConversationHistory)

  // Scoped calls never trigger a legacy getMessageById pre-lookup.
  await backend.updateMessageContent('m1', 't1', 'next', 3, undefined, 'known-sess')
  await backend.getByConversationId('turn-1', 't1', 'known-sess')
  expect(lookups).toEqual([])
  expect(updateArgs[0]).toEqual(['m1', 't1', 'next', 3, undefined, 'known-sess'])
  expect(getByConvArgs[0]).toEqual(['turn-1', 't1', 'known-sess'])

  // Legacy ID-only calls resolve once and forward ownerSessionId to avoid a second full scan.
  await backend.deleteMessage('m2', 't1')
  await backend.updateMessageContent('m3', 't1', 'edited', 4)
  expect(lookups).toEqual(['m2', 'm3'])
  expect(deleteArgs[0]).toEqual(['m2', 't1', 'resolved-sess'])
  expect(updateArgs[1]).toEqual(['m3', 't1', 'edited', 4, undefined, 'resolved-sess'])
})
