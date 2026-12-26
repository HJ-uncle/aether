import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitBranchCompareResult, GitHeadFileResult } from '@shared/git-types'
import type { GitTarget } from '../git/git-target'

const state = vi.hoisted(() => ({ remote: false }))
const transport = vi.hoisted(() => ({
  gitRead: vi.fn(),
  gitAction: vi.fn(),
  gitLocal: vi.fn(),
  gitLocalFallback: vi.fn()
}))

const { MockGitRequestError } = vi.hoisted(() => {
  class MockGitRequestError extends Error {
    constructor(readonly failure: { success: false; error: string }) {
      super(failure.error)
      this.name = 'GitRequestError'
    }
  }
  return { MockGitRequestError }
})

vi.mock('../engine/source', () => ({
  isRemoteEngine: () => state.remote
}))

vi.mock('../git/git-target', () => ({
  GitRequestError: MockGitRequestError,
  gitRead: transport.gitRead,
  gitAction: transport.gitAction,
  gitLocal: transport.gitLocal,
  gitLocalFallback: transport.gitLocalFallback,
  gitFailure: (error: unknown) => ({ success: false, error: String(error) }),
  gitFilePath: (path: string) => path,
  captureWorkspaceGitTarget: vi.fn()
}))

import { createGitClient } from '../git/git-client'

const sessionTarget = {
  route: 'session',
  sessionId: 'sess-1',
  root: 'D:\\dev\\aether',
  cwd: '.',
  bindingEpoch: 'epoch-1'
} as unknown as GitTarget

const localTarget = {
  route: 'local',
  sessionId: '',
  root: '',
  cwd: 'D:\\dev\\aether',
  bindingEpoch: ''
} as unknown as GitTarget

const sampleCompare: GitBranchCompareResult = {
  success: true,
  baseRef: 'main',
  headRef: 'feat/review',
  mergeBase: '1111111111111111111111111111111111111111',
  commitCount: 2,
  files: [{ path: 'src/app.ts', code: 'M', additions: 4, deletions: 1, binary: false }]
}

describe('gitCompareBranch and gitShowCommitFile routing', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    state.remote = false
  })

  it('uses engine /git/compare-branch for session route in both local and remote engine modes', async () => {
    transport.gitRead.mockResolvedValue(sampleCompare)

    state.remote = false
    await expect(createGitClient(sessionTarget).gitCompareBranch('main')).resolves.toEqual(sampleCompare)
    expect(transport.gitRead).toHaveBeenLastCalledWith(sessionTarget, 'compare-branch', { baseRef: 'main' })

    state.remote = true
    await expect(createGitClient(sessionTarget).gitCompareBranch('origin/main')).resolves.toEqual(sampleCompare)
    expect(transport.gitRead).toHaveBeenLastCalledWith(sessionTarget, 'compare-branch', {
      baseRef: 'origin/main'
    })
    expect(transport.gitLocalFallback).not.toHaveBeenCalled()
  })

  it('falls back to local IPC compareBranch when local engine does not implement compare-branch yet', async () => {
    state.remote = false
    transport.gitRead.mockRejectedValue(
      new MockGitRequestError({ success: false, error: '不支持的 Git 查询: compare-branch' })
    )
    const compareBranchApi = vi.fn().mockResolvedValue(sampleCompare)
    transport.gitLocalFallback.mockImplementation(
      async (_target: GitTarget, action: (api: { compareBranch: typeof compareBranchApi }, localCwd: string) => unknown) =>
        action({ compareBranch: compareBranchApi }, 'D:\\dev\\aether')
    )

    const result = await createGitClient(sessionTarget).gitCompareBranch('main')
    expect(result).toEqual(sampleCompare)
    expect(transport.gitLocalFallback).toHaveBeenCalledTimes(1)
    expect(compareBranchApi).toHaveBeenCalledWith('D:\\dev\\aether', 'main')
  })

  it('returns an upgrade hint instead of calling local IPC when remote engine lacks compare-branch', async () => {
    state.remote = true
    transport.gitRead.mockRejectedValue(
      new MockGitRequestError({ success: false, error: '不支持的 Git 查询: compare-branch' })
    )

    const result = await createGitClient(sessionTarget).gitCompareBranch('main')
    expect(result).toEqual({
      success: false,
      error: '当前远程引擎版本暂不支持分支对比 Review，请升级引擎后重试。'
    })
    expect(transport.gitLocalFallback).not.toHaveBeenCalled()
  })

  it('propagates non-route errors from /git/compare-branch without falling back', async () => {
    state.remote = false
    transport.gitRead.mockRejectedValue(new MockGitRequestError({ success: false, error: 'Git 仓库正在处理其他操作' }))

    await expect(createGitClient(sessionTarget).gitCompareBranch('main')).rejects.toThrow('Git 仓库正在处理其他操作')
    expect(transport.gitLocalFallback).not.toHaveBeenCalled()
  })

  it('uses local IPC directly when target route is local', async () => {
    const compareBranchApi = vi.fn().mockResolvedValue(sampleCompare)
    transport.gitLocal.mockImplementation(
      async (_target: GitTarget, action: (api: { compareBranch: typeof compareBranchApi }) => unknown) =>
        action({ compareBranch: compareBranchApi })
    )

    await expect(createGitClient(localTarget).gitCompareBranch('main')).resolves.toEqual(sampleCompare)
    expect(compareBranchApi).toHaveBeenCalledWith('D:\\dev\\aether', 'main')
    expect(transport.gitRead).not.toHaveBeenCalled()
  })

  it('falls back to head-file-content when an older engine rejects HEAD in show-commit-file', async () => {
    const headFile: GitHeadFileResult = { success: true, content: 'latest\n' }
    transport.gitRead
      .mockRejectedValueOnce(new MockGitRequestError({ success: false, error: 'hash 无效' }))
      .mockResolvedValueOnce(headFile)

    await expect(createGitClient(sessionTarget).gitShowCommitFile('HEAD', 'src/app.ts')).resolves.toEqual(headFile)
    expect(transport.gitRead).toHaveBeenNthCalledWith(1, sessionTarget, 'show-commit-file', {
      hash: 'HEAD',
      path: 'src/app.ts'
    })
    expect(transport.gitRead).toHaveBeenNthCalledWith(2, sessionTarget, 'head-file-content', {
      path: 'src/app.ts'
    })
  })

  it('does not swallow hash validation errors for non-HEAD revisions', async () => {
    transport.gitRead.mockRejectedValueOnce(new MockGitRequestError({ success: false, error: 'hash 无效' }))

    await expect(createGitClient(sessionTarget).gitShowCommitFile('bad-ref', 'src/app.ts')).rejects.toThrow('hash 无效')
    expect(transport.gitRead).toHaveBeenCalledTimes(1)
  })
})
