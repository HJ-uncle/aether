// 提交信息上下文与空变更防护：干净工作区不得产出可送模型的 aiContext。
import { beforeEach, expect, it, vi } from 'vitest'
import type { GitFileChange, GitStatusResult, GitSuggestMessageResult } from '@shared/git-types'
import type { GitTarget } from '../git/git-target'

const transport = vi.hoisted(() => ({ gitAction: vi.fn(), gitRead: vi.fn() }))
vi.mock('../git/git-target', () => ({
  gitAction: transport.gitAction,
  gitRead: transport.gitRead,
  gitLocal: vi.fn(),
  gitFailure: (error: unknown) => ({ success: false, error: String(error) }),
  gitFilePath: (path: string) => path,
  captureWorkspaceGitTarget: vi.fn()
}))
vi.mock('../engine/source', () => ({ isRemoteEngine: () => true }))

import { prepareCommitSuggestion } from '../git/commit-message'
import { buildRemoteCommitAiContext, createGitClient } from '../git/git-client'

const target = { route: 'session', sessionId: 's', root: '/repo', cwd: '.', bindingEpoch: 'e' } as unknown as GitTarget
const file = (path: string, overrides: Partial<GitFileChange> = {}): GitFileChange => ({
  path,
  changeType: 'modified',
  staged: false,
  stagedChange: null,
  unstagedChange: 'modified',
  binary: false,
  additions: 1,
  deletions: 0,
  ...overrides
})

const single = '【文件状态】\nM\tContextMenu.tsx\n\n【逐文件行数】\n1\t1\tContextMenu.tsx'
const title = 'fix(ui): 让子菜单浮层跟随动画开关'
const verbose = `${title}\n\n1. 修改 open\n2. 修改 present\n3. 修改 onClose`

it('单行替换只保留标题，即使模型仍然罗列参数', () => {
  const request = prepareCommitSuggestion(`${single}\n\n【diff 片段】\n-present: true\n+present: motion.present`)
  expect(request.systemPrompt).toContain('只输出一行标题')
  expect(request.clean('```text\n提交信息：' + verbose + '\n```')).toBe(title)
  expect(request.clean('<think>...</think>')).toBe('')
  const breaking = `${title}\n\nBREAKING CHANGE: 移除旧接口`
  expect(request.clean(breaking)).toBe(breaking)
})

it('远程暂存区单行新增也只保留标题', () => {
  const change = file('ContextMenu.tsx')
  const request = prepareCommitSuggestion(buildRemoteCommitAiContext([change], [{ change }], true))
  expect(request.clean(verbose)).toBe(title)
})

it.each([
  single.replace('1\t1', '18\t12'),
  single + '\n\n【未跟踪文件】\nnew.ts',
  single.replace('M\t', 'M\tother.ts\nM\t'),
  '【文件状态】\nM\tapp.ts'
])('复杂变更或统计不全时保留正文：%s', (context) => {
  const request = prepareCommitSuggestion(context)
  expect(request.userPrompt).toContain(context)
  expect(request.clean(verbose)).toBe(verbose)
})

beforeEach(() => {
  vi.resetAllMocks()
})

it('空文件清单不产出任何上下文，避免只有标题的空提示送给模型', () => {
  expect(buildRemoteCommitAiContext([], [], false)).toBe('')
  expect(buildRemoteCommitAiContext([], [], true)).toBe('')
})

it('有改动时仍生成完整的文件状态与行数上下文', () => {
  const change = file('src/a.ts')
  const context = buildRemoteCommitAiContext([change], [{ change }], false)
  expect(context).toContain('【文件状态】')
  expect(context).toContain('modified\tsrc/a.ts')
})

it('引擎对干净工作区返回 success 兜底文案时，客户端仍判定为无可总结改动', async () => {
  // 旧引擎行为：工作区干净也返回 success + 「更新项目文件」。
  transport.gitAction.mockResolvedValue({ success: true, message: '更新项目文件' } satisfies GitSuggestMessageResult)
  transport.gitRead.mockResolvedValue({ success: true, isRepo: true, files: [] } satisfies GitStatusResult)
  const result = await createGitClient(target).gitSuggestCommitMessage()
  expect(result.success).toBe(false)
  expect(result.error).toContain('没有可总结的改动')
  expect(result.aiContext).toBeUndefined()
  // 只读了 status，不应再逐文件读 diff。
  expect(transport.gitRead).toHaveBeenCalledTimes(1)
})

it('工作区有改动时保留引擎兜底文案并补齐 aiContext', async () => {
  transport.gitAction.mockResolvedValue({ success: true, message: '更新 1 个文件' } satisfies GitSuggestMessageResult)
  transport.gitRead.mockImplementation(async (_target: GitTarget, op: string) => {
    if (op === 'status') return { success: true, isRepo: true, files: [file('src/a.ts')] } satisfies GitStatusResult
    if (op === 'diff') return { success: true, diff: { path: 'src/a.ts', changeType: 'modified', binary: false, oldContent: '', newContent: '', hunks: [] } }
    throw new Error(`unexpected op ${op}`)
  })
  const result = await createGitClient(target).gitSuggestCommitMessage()
  expect(result.success).toBe(true)
  expect(result.message).toBe('更新 1 个文件')
  expect(result.aiContext).toContain('src/a.ts')
})

it('读取状态失败时保持错误而不是退回兜底文案', async () => {
  transport.gitAction.mockResolvedValue({ success: true, message: '更新项目文件' } satisfies GitSuggestMessageResult)
  transport.gitRead.mockResolvedValue({ success: false, error: '状态读取失败' })
  await expect(createGitClient(target).gitSuggestCommitMessage()).rejects.toThrow('状态读取失败')
})

function legacy(files: GitFileChange[], diffFor = (path: string): unknown => ({
  path, binary: false, hunks: [], oldContent: '旧引擎返回的原文', newContent: '旧引擎返回的全文'
})): Promise<GitSuggestMessageResult> {
  transport.gitAction.mockResolvedValue({ success: true, aiContext: '  ', message: '兜底文案' })
  transport.gitRead.mockImplementation(async (scope, op, query) => {
    expect(scope).toBe(target)
    if (op === 'status') return { success: true, files }
    expect(op).toBe('diff')
    return { success: true, diff: diffFor(query.path) }
  })
  return createGitClient(target).gitSuggestCommitMessage()
}

const queries = (): Array<Record<string, string>> => transport.gitRead.mock.calls.slice(1).map(call => call[2])
const hunk = (added: string, removed?: string): unknown => ({
  oldStart: 1, oldLines: removed ? 1 : 0, newStart: 1, newLines: 1,
  lines: [...(removed ? [{ type: 'delete', content: removed }] : []), { type: 'add', content: added }]
})

it.each([
  { success: true, message: '建议', aiContext: '引擎已返回上下文' },
  { success: false, error: '引擎拒绝请求' }
])('引擎已有上下文或明确失败时不另读状态：$success', async result => {
  transport.gitAction.mockResolvedValue(result)
  expect(await createGitClient(target).gitSuggestCommitMessage()).toBe(result)
  expect(transport.gitAction).toHaveBeenCalledWith(target, 'suggest-message')
  expect(transport.gitRead).not.toHaveBeenCalled()
})

it.each([
  { truncated: true }, { phase: 'tracked' }, { untrackedMode: 'normal' },
  { untrackedMode: 'no' }, { transientTruncation: true }, { files: undefined }
])('状态不完整时不把局部范围当作本次提交：%j', async partial => {
  transport.gitAction.mockResolvedValue({ success: true, message: '兜底文案' })
  transport.gitRead.mockResolvedValue({ success: true, files: [file('a.ts')], ...partial })
  const result = await createGitClient(target).gitSuggestCommitMessage()
  expect(result).toMatchObject({ success: false, error: expect.stringContaining('不完整') })
  expect(transport.gitRead).toHaveBeenCalledTimes(1)
})

it('读取样本时绑定切换或服务失败立即终止，不启动后续请求', async () => {
  const files = [file('a.ts'), file('b.ts')]
  const rebound = new Error('任务 Git 工作区已重新绑定')
  transport.gitRead.mockResolvedValueOnce({ success: true, files }).mockRejectedValueOnce(rebound)
  await expect(legacy(files)).rejects.toBe(rebound)
  expect(transport.gitRead).toHaveBeenCalledTimes(2)
  transport.gitRead.mockResolvedValueOnce({ success: true, files }).mockResolvedValueOnce({ success: false, error: '差异失败' })
  await expect(legacy(files)).rejects.toThrow('差异失败')
  expect(transport.gitRead).toHaveBeenCalledTimes(4)
})

it.each([[1, 1], [5, 5], [6, 5], [30, 5], [31, 7], [100, 7], [101, 8], [1000, 8]])(
  '%i 个改动只采样 %i 个，范围与行数不随采样截断', async (count, limit) => {
    const files = Array.from({ length: count }, (_, i) => file(`src/foo/${i}.ts`))
    files[count - 1] = file('src/bar/last.ts')
    const { aiContext } = await legacy(files, path => ({ hunks: [hunk(path + 'x'.repeat(20_000))] }))
    expect(queries()).toHaveLength(limit)
    expect(queries()).toContainEqual({ path: 'src/bar/last.ts', staged: 'false', includeContent: 'false' })
    expect(aiContext).toContain(`工作区共 ${count} 个文件，+${count} -0`)
    expect(aiContext).toContain('+src/bar/last.ts')
    expect(aiContext?.length).toBeLessThanOrEqual(12_000)
    expect(prepareCommitSuggestion(aiContext!).clean(verbose)).toBe(count === 1 ? title : verbose)
  }
)

it('核心实现优先于锁文件、生成物、测试、二进制和同名文件', async () => {
  const paths = ['package-lock.json', 'dist/bundle.js', 'i18n.generated.ts', 'src/util.test.ts',
    'src/a/index.ts', 'src/b/index.ts', 'src/c/index.ts', 'src/a/store.ts', 'src/d/router.ts',
    'src/e/model.ts', 'src/f/client.ts']
  const { aiContext } = await legacy([
    file('image.png', { binary: true }),
    ...paths.map((path, i) => file(path, { additions: i < 4 ? 5000 : 1 }))
  ])
  const sampled = queries().map(query => query.path)
  expect(sampled).toHaveLength(5)
  expect(sampled).toEqual(expect.arrayContaining(paths.slice(-4)))
  expect(sampled.filter(path => path.endsWith('index.ts'))).toHaveLength(1)
  expect(aiContext).toContain('二进制 1 个')
  expect(aiContext).not.toContain('旧引擎返回')
})

it('暂存文件优先，MM 只计暂存侧，老引擎忽略 includeContent 也不拼接全文', async () => {
  const { aiContext } = await legacy([
    file('other.ts'), file('pending.ts', { unstagedChange: 'untracked' }),
    file('mixed.ts', { stagedChange: 'modified', additions: 99, stagedAdditions: 1, stagedDeletions: 1 })
  ])
  expect(queries()).toEqual([{ path: 'mixed.ts', staged: 'true', includeContent: 'false' }])
  expect(aiContext).toContain('暂存区共 1 个文件，+1 -1')
  expect(aiContext).not.toMatch(/other|pending|旧引擎返回/)
  expect(prepareCommitSuggestion(aiContext!).clean(verbose)).toBe(title)
})

it('暂存新增已跟踪，按真实 hunk 统计，不将工作区全文混入暂存样本', async () => {
  const change = file('new.ts', { stagedChange: 'added', additions: 100 })
  const { aiContext } = await legacy([change], () => ({ hunks: [hunk('已暂存')], newContent: '未暂存' }))
  expect(queries()).toEqual([{ path: 'new.ts', staged: 'true', includeContent: 'false' }])
  expect(aiContext).toContain('+已暂存')
  expect(aiContext).not.toContain('未暂存')
  expect(prepareCommitSuggestion(aiContext!).clean(verbose)).toBe(title)
})

it('未跟踪文件只取有限预览，不因缺乏可靠统计误判单行', async () => {
  const change = file('new.ts', { unstagedChange: 'untracked' })
  const { aiContext } = await legacy([change], () => ({ hunks: [], newContent: '开头\n'.repeat(120) + '尾部' }))
  expect(queries()).toEqual([{ path: 'new.ts', staged: 'false' }])
  expect(aiContext).toContain('+开头')
  expect(aiContext).not.toContain('尾部')
  expect(prepareCommitSuggestion(aiContext!).clean(verbose)).toBe(verbose)
})

it('重复片段只出现一次，纯空白调整缩短预览，文件仍计入范围', async () => {
  const { aiContext } = await legacy([file('a.ts'), file('b.ts'), file('c.ts')], path => ({
    hunks: [path === 'c.ts' ? hunk(' '.repeat(300) + 'foo()', 'foo()') : hunk('共同改动')]
  }))
  expect(aiContext).toContain('工作区共 3 个文件，+3 -1')
  expect(aiContext?.match(/共同改动/g)).toHaveLength(1)
  expect(aiContext).not.toContain(' '.repeat(300))
})
