import { expect, it, vi } from 'vitest'
import type { EngineFileChange } from '../ipc'
import { deferredChangeContentKey, hydrateDeferredChange, resolveChangeContent, watchChangeContent } from '../../renderer/src/features/artifacts/deferred-change'
import { artifactDiffViewKey, reconcileArtifactChanges, sameArtifactChange } from '../../renderer/src/features/artifacts/session-artifacts'
import { sessionFileChangeCode, sessionFileChangeStats } from '../../renderer/src/features/artifacts/file-change-presentation'
import { turnFileChangeSummaries } from '../../renderer/src/features/artifacts/turn-file-changes'
import { sessionArtifacts } from '../../renderer/src/features/sessions/state'

const row: EngineFileChange = { sessionId: 's', path: '/work/a.ts', id: 'op', createdAt: 1, kind: 'write', status: 'pending',
  oldContent: null, newContent: null, truncated: false, deferredContent: true }
const detail = { ...row, deferredContent: false, oldContent: 'before', newContent: '' }

it('does not infer file creation or zero lines from deferred placeholders', async () => {
  expect(sessionFileChangeCode(row)).toBe('M')
  expect(sessionFileChangeCode({ ...row, oldHash: 'missing' })).toBe('U')
  expect(sessionFileChangeStats(row)).toBeNull()
  const read = vi.fn(async () => detail)
  expect(await resolveChangeContent('s', detail, read)).toBe(detail)
  expect(read).not.toHaveBeenCalled()
  const restored = await resolveChangeContent('s', row, read)
  expect(read).toHaveBeenCalledExactlyOnceWith('s', 'op')
  expect(restored.newContent).toBe('')
  expect(sessionFileChangeStats(restored)).toMatchObject({ removed: 1, added: 0 })
})

it('keeps the original receipt for historical fallback without fetching while listing', () => {
  const messages = [{ tools: [{ state: 'done', change: row }] }] as Parameters<typeof sessionArtifacts>[0]
  expect(sessionArtifacts(messages, [], 's')[0]).toMatchObject({ content: null, deferredReceipt: row })
  expect(sessionArtifacts(messages, [], 'other')).toEqual([])
})

it('uses only ordered operation endpoints and preserves aggregate metadata', async () => {
  const first = { ...row, id: 'z', newHash: 'bridge' }
  const last = { ...detail, id: 'a', createdAt: 2, oldHash: 'bridge', newContent: 'after' }
  const [summary] = turnFileChangeSummaries('s', 'turn', [last, first])
  expect(summary.deferredContent).toBe(true)
  const read = vi.fn(async (_session: string, id: string) => id === 'z' ? { ...detail, id } : last)
  const projection = { ...summary, changeIds: ['z', 'middle', 'a'], requiresExplicitRevert: true }
  const restored = await resolveChangeContent('s', projection, read)
  expect(read.mock.calls).toEqual([['s', 'z'], ['s', 'a']])
  expect(restored).toEqual({ ...projection, oldContent: 'before', newContent: 'after', deferredContent: false })
})

it('previews only verified outer endpoints of a binary segment, never intermediate versions', async () => {
  const projection = { ...row, path: '/work/a.png', truncated: true, changeIds: ['create', 'middle', 'update'] }
  const before = { base64: 'AQ==', size: 1 }, middle = { base64: 'Ag==', size: 1 }, after = { base64: 'Aw==', size: 1 }
  const read = async (_session: string, id: string) => ({ ...projection, id, deferredContent: false,
    snapshotPreview: id === 'create' ? { before, after: middle } : { before: middle, after } })
  const detail = await resolveChangeContent('s', projection, read)
  expect(detail.snapshotPreview).toEqual({ before, after })
  expect(hydrateDeferredChange(projection, detail).snapshotPreview).toEqual({ before, after })
  const partial = await resolveChangeContent('s', projection, async (s, id) => id === 'create'
    ? { ...projection, id, deferredContent: false } : read(s, id))
  expect(partial.snapshotPreview).toEqual({ after })
})

it('rejects foreign, incomplete or mismatched details and allows retry after failure', async () => {
  const read = vi.fn(async () => detail)
  await expect(resolveChangeContent('other', row, read)).rejects.toThrow()
  expect(read).not.toHaveBeenCalled()
  for (const invalid of [row, { ...detail, sessionId: 'other' }, { ...detail, path: '/other' }, { ...detail, id: 'wrong' }]) {
    await expect(resolveChangeContent('s', row, async () => invalid)).rejects.toThrow()
  }
  read.mockRejectedValueOnce(new Error('offline'))
  const received = vi.fn()
  watchChangeContent('s', row, read, received)
  await vi.waitFor(() => expect(received).toHaveBeenCalledWith(undefined))
  watchChangeContent('s', row, read, received)
  await vi.waitFor(() => expect(received).toHaveBeenLastCalledWith(expect.objectContaining({ oldContent: 'before' })))
})

it.each([true, false])('ignores late same-ID responses after switching session (failure: %s)', async fail => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const receive = vi.fn()
  const stop = watchChangeContent('s', row, async () => { await pending; if (fail) throw new Error(); return detail }, receive)
  stop()
  watchChangeContent('next', { ...row, sessionId: 'next' }, async () => ({ ...detail, sessionId: 'next' }), receive)
  await vi.waitFor(() => expect(receive).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'next' })))
  release()
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(receive).toHaveBeenCalledTimes(1)
})

it('reconciles structured createdDirectories metadata without churning poll references', () => {
  const withDirs: EngineFileChange = {
    ...row,
    createdDirectories: [{ path: '/work/.e2e-tmp/run-1', dev: 1, ino: 2, birthtimeMs: 3 }]
  } as EngineFileChange & { createdDirectories: Array<{ path: string; dev: number; ino: number; birthtimeMs: number }> }
  const polledClone = structuredClone(withDirs)
  const previous = [withDirs]
  expect(reconcileArtifactChanges(previous, [polledClone])).toBe(previous)

  const changedDir = structuredClone(withDirs) as EngineFileChange & { createdDirectories: Array<{ path: string; dev: number; ino: number; birthtimeMs: number }> }
  changedDir.createdDirectories[0].ino = 99
  const updated = reconcileArtifactChanges(previous, [changedDir])
  expect(updated).not.toBe(previous)
  expect(sameArtifactChange(withDirs, changedDir)).toBe(false)
})

it('keeps deferred content identity and live diff viewport key stable across polls and same-segment edits', () => {
  const first = { ...row, id: 'c1', seq: 1, oldHash: 'sha256:aaa', newHash: 'sha256:bbb', turnId: 'turn-1' }
  const second = { ...row, id: 'c2', seq: 2, oldHash: 'sha256:bbb', newHash: 'sha256:ccc', turnId: 'turn-1' }
  const [turnSummaryA] = turnFileChangeSummaries('s', 'turn-1', [first])
  const [turnSummaryB] = turnFileChangeSummaries('s', 'turn-1', [first])
  // Freshly derived turn summaries must share the same deferred content key so
  // background polls for unrelated files do not refetch or unmount the diff.
  expect(turnSummaryA).not.toBe(turnSummaryB)
  expect(deferredChangeContentKey('s', turnSummaryA)).toBe(deferredChangeContentKey('s', turnSummaryB))

  const hydrated = hydrateDeferredChange(
    { ...turnSummaryB, status: 'kept' },
    { ...turnSummaryA, deferredContent: false, oldContent: 'old', newContent: 'new' },
  )
  expect(hydrated).toMatchObject({ status: 'kept', deferredContent: false, oldContent: 'old', newContent: 'new' })

  // Extending the same continuous turn segment changes content key (triggers
  // background hydration) while keeping the viewport key stable (no scroll reset).
  const [extendedSummary] = turnFileChangeSummaries('s', 'turn-1', [first, second])
  expect(deferredChangeContentKey('s', extendedSummary)).not.toBe(deferredChangeContentKey('s', turnSummaryA))
  const scope = { kind: 'turn', turnId: 'turn-1' } as const
  expect(artifactDiffViewKey(scope, '/work/a.ts', { scope: 'turn', change: turnSummaryA }))
    .toBe(artifactDiffViewKey(scope, '/work/a.ts', { scope: 'turn', change: extendedSummary }))

  // Switching files, scopes, discontinuous segments or operations changes the key.
  expect(artifactDiffViewKey(scope, '/work/a.ts', { scope: 'turn', change: turnSummaryA }))
    .not.toBe(artifactDiffViewKey(scope, '/work/b.ts', { scope: 'turn', change: turnSummaryA }))
  expect(artifactDiffViewKey(scope, '/work/a.ts', { scope: 'operation', change: first }))
    .not.toBe(artifactDiffViewKey(scope, '/work/a.ts', { scope: 'operation', change: second }))
})
