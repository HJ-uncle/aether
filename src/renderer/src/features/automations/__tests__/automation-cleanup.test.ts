import { beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteCompletedAutomations, type AutomationJob } from '../automation-client'

const request = vi.fn()
let source = 1
vi.mock('@renderer/core/engine/client', () => ({ requestOrThrow: (...args: unknown[]) => request(...args) }))
vi.mock('@renderer/core/engine/source', () => ({
  getEngineSource: () => source,
  assertEngineSource: (stamp: number) => { if (stamp !== source) throw new Error('engine changed') }
}))

function completed(id: string): AutomationJob {
  return {
    id, name: id, message: 'test', tenantId: 'default', sessionId: null, cronExpr: null,
    createdAt: 100, updatedAt: 200, lastRunAt: 200, revision: 2, scheduleRevision: 1, enabled: false,
    configuration: {
      version: 2, schedule: { kind: 'once', runAt: 200, timeZone: 'UTC' },
      target: { kind: 'standalone' }, notificationPolicy: 'silent', toolProfile: 'general'
    }
  }
}

describe('confirmed automation cleanup', () => {
  const jobs = [completed('one'), completed('two'), completed('three')]
  const current = (): boolean => source === 1
  beforeEach(() => { request.mockReset(); source = 1 })

  it('only deletes the confirmed snapshot, not newer completions', async () => {
    request.mockResolvedValueOnce([...jobs, completed('new')]).mockResolvedValue({ deleted: true })
    const result = await deleteCompletedAutomations(jobs, current)
    expect(result).toEqual({ removed: new Set(['one', 'two', 'three']) })
    expect(request.mock.calls.slice(1)).toEqual(jobs.map(job => [{ method: 'DELETE', path: `/cron/${job.id}` }]))
  })

  it.each([{ enabled: true }, { nextRunAt: 300 }, { lastRunAt: undefined }, { revision: 3 }])(
    'stops before any delete when a confirmed job changed: %o', async change => {
      request.mockResolvedValueOnce([jobs[0], { ...jobs[1], ...change }, jobs[2]])
      const result = await deleteCompletedAutomations(jobs, current)
      expect(result?.error).toBeTruthy()
      expect(result?.removed.size).toBe(0)
      expect(request).toHaveBeenCalledTimes(1)
    }
  )

  it('does not run on an obsolete source, or continue after the source changes during a delete', async () => {
    source = 2
    expect(await deleteCompletedAutomations(jobs, current)).toBeNull()
    expect(request).not.toHaveBeenCalled()
    source = 1
    request.mockResolvedValueOnce(jobs).mockImplementationOnce(() => { source = 2; return { deleted: true } })
    expect(await deleteCompletedAutomations(jobs, current)).toBeNull()
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('keeps the successful prefix and does not count a negative acknowledgement as success', async () => {
    request.mockResolvedValueOnce(jobs).mockResolvedValueOnce({ deleted: true }).mockResolvedValueOnce({ deleted: false })
    const result = await deleteCompletedAutomations(jobs, current)
    expect(result?.error).toBeTruthy()
    expect(result?.removed).toEqual(new Set(['one']))
    expect(request).toHaveBeenCalledTimes(3)
  })
})
