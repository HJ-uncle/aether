import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteFileTool } from '../basic.js'
import { computeTrashTimeoutMs, moveManyToSystemTrash, moveToSystemTrash } from '../trash.js'
import type { AgentContext } from '../../../core/agent-context/index.js'
import type { RecordChangeInput } from '../../../storage/changes/index.js'

const { record, records, recordDeletedDirectories, deletedDirectoryRecords } = vi.hoisted(() => ({
  record: vi.fn(),
  records: [] as RecordChangeInput[],
  recordDeletedDirectories: vi.fn(),
  deletedDirectoryRecords: [] as Array<{ path: string; dev: number; ino: number; birthtimeMs: number }>,
}))

vi.mock('../../../storage/changes/index.js', () => ({
  ChangeStore: class {
    record = record
    recordDeletedDirectories = recordDeletedDirectories
  },
}))

vi.mock('../../../workspace/index.js', () => ({
  workspaceManager: {
    resolveSafePath: (ctx: AgentContext, file: string) => {
      const resolved = path.resolve(ctx.cwd!, file)
      const root = path.resolve(ctx.cwd!)
      const rel = path.relative(root, resolved)
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`Path escapes workspace: ${file}`)
      }
      return resolved
    },
  },
}))

vi.mock('../trash.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../trash.js')>()
  return {
    ...actual,
    moveToSystemTrash: vi.fn(),
    moveManyToSystemTrash: vi.fn(),
  }
})

const fixtureRoot = path.resolve('.e2e-tmp', 'delete-file-batch')
let root: string
let ctx: AgentContext

beforeEach(() => {
  fs.mkdirSync(fixtureRoot, { recursive: true })
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(fixtureRoot, 'aether-delete-batch-')))
  ctx = {
    tenantId: 'test',
    sessionId: 'session-1',
    cwd: root,
    logger: { warn: vi.fn() },
  } as unknown as AgentContext
  records.length = 0
  deletedDirectoryRecords.length = 0
  record.mockReset().mockImplementation(async (_tenant, input: RecordChangeInput) => {
    records.push(input)
    return { ...input, id: `change-${records.length}`, status: 'pending' }
  })
  recordDeletedDirectories.mockReset().mockImplementation(async (_tenant, _input, dirs: Array<{ path: string; dev: number; ino: number; birthtimeMs: number }>) => {
    deletedDirectoryRecords.push(...dirs)
    return dirs.map((directory, idx) => ({
      id: `dir-change-${deletedDirectoryRecords.length + idx}`,
      path: directory.path,
      kind: 'delete',
      entryType: 'directory',
      directory,
      oldContent: 'directory',
      newContent: null,
      status: 'pending',
    }))
  })
  vi.mocked(moveToSystemTrash).mockReset().mockImplementation(async (file) => {
    fs.renameSync(file, `${file}.trashed`)
  })
  vi.mocked(moveManyToSystemTrash).mockReset().mockImplementation(async (files) => {
    return files.map((file) => {
      fs.renameSync(file, `${file}.trashed`)
      return { path: file, ok: true }
    })
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  const resolved = path.resolve(root)
  const tmpDir = fs.realpathSync.native(fixtureRoot)
  if (path.dirname(resolved) !== tmpDir || !path.basename(resolved).startsWith('aether-delete-batch-')) {
    throw new Error('Unsafe fixture cleanup')
  }
  fs.rmSync(resolved, { recursive: true, force: true })
})

describe('delete_file single & batch support', () => {
  it('keeps single-file path behavior backward compatible', async () => {
    const file = path.join(root, 'single.txt')
    fs.writeFileSync(file, 'hello', 'utf8')

    const result = await deleteFileTool.execute({ path: 'single.txt' }, ctx)
    expect(result.success).toBe(true)
    expect(result.output).toBe('Moved to trash: single.txt')
    expect(result.change).toBeDefined()
    expect(moveToSystemTrash).toHaveBeenCalledTimes(1)
    expect(moveManyToSystemTrash).not.toHaveBeenCalled()
    expect(records).toHaveLength(1)
  })

  it('deletes multiple files in one moveManyToSystemTrash call and records every change', async () => {
    const names = ['a.lock', 'b.lock', '测试 空格\'引号.txt']
    for (const name of names) {
      fs.writeFileSync(path.join(root, name), `content:${name}`, 'utf8')
    }

    const result = await deleteFileTool.execute({ paths: names }, ctx)
    expect(result.success).toBe(true)
    expect(moveManyToSystemTrash).toHaveBeenCalledTimes(1)
    expect(vi.mocked(moveManyToSystemTrash).mock.calls[0][0]).toHaveLength(3)
    expect(result.changes).toHaveLength(3)
    expect(records).toHaveLength(3)
    expect(result.metadata).toMatchObject({
      batch: true,
      batchStatus: 'all_succeeded',
      succeededCount: 3,
      failedCount: 0,
    })
  })

  it('throttles a burst of delete receipts without losing the absolute count', async () => {
    const paths = Array.from({ length: 20 }, (_, i) => `file-${i}.txt`)
    for (const file of paths) fs.writeFileSync(path.join(root, file), 'data')
    // Advance the clock once, when the eleventh change is recorded.
    vi.spyOn(performance, 'now').mockImplementation(() => records.length < 11 ? 100 : 1100)
    const progress = vi.fn()
    const result = await deleteFileTool.execute({ paths }, { ...ctx, currentToolCallId: 'delete', emitFileBatchProgress: progress })
    expect(result.success, result.output).toBe(true)
    expect(records).toHaveLength(20)
    expect(progress.mock.calls).toEqual([0, 1, 11].map(processed => [{ toolCallId: 'delete', processed, total: 20 }]))
  })

  it('rejects invalid or conflicting arguments before mutating anything', async () => {
    ctx.currentToolCallId = 'delete'; ctx.emitFileBatchProgress = vi.fn()
    const file = path.join(root, 'keep.txt')
    fs.writeFileSync(file, 'keep', 'utf8')

    expect((await deleteFileTool.execute({}, ctx)).success).toBe(false)
    expect((await deleteFileTool.execute({ path: '', paths: [] }, ctx)).success).toBe(false)
    expect((await deleteFileTool.execute({ path: null, paths: null }, ctx)).success).toBe(false)
    expect((await deleteFileTool.execute({ path: 'keep.txt', paths: ['other.txt'] }, ctx)).success).toBe(false)
    expect((await deleteFileTool.execute({ path: '../outside.txt', paths: ['keep.txt'] }, ctx)).success).toBe(false)
    expect((await deleteFileTool.execute({ paths: [] }, ctx)).success).toBe(false)
    expect((await deleteFileTool.execute({ paths: ['keep.txt', './keep.txt'] }, ctx)).success).toBe(false)
    expect((await deleteFileTool.execute({ paths: ['keep.txt', '../outside.txt'] }, ctx)).success).toBe(false)
    expect((await deleteFileTool.execute({ paths: Array.from({ length: 201 }, (_, i) => `f-${i}.txt`) }, ctx)).success).toBe(false)

    expect(ctx.emitFileBatchProgress).not.toHaveBeenCalled()
    expect(moveManyToSystemTrash).not.toHaveBeenCalled()
    expect(moveToSystemTrash).not.toHaveBeenCalled()
    expect(fs.existsSync(file)).toBe(true)
  })

  it('tolerates empty placeholder sibling fields and redundant path already included in paths', async () => {
    const f1 = path.join(root, 'p1.txt')
    const f2 = path.join(root, 'p2.txt')
    const f3 = path.join(root, 'p3.txt')
    const f4 = path.join(root, 'p4.txt')
    const f5 = path.join(root, 'p5.txt')
    for (const f of [f1, f2, f3, f4, f5]) fs.writeFileSync(f, 'x', 'utf8')

    const r1 = await deleteFileTool.execute({ path: 'p1.txt', paths: [] }, ctx)
    expect(r1.success).toBe(true)
    expect(fs.existsSync(f1)).toBe(false)

    const r2 = await deleteFileTool.execute({ path: 'p2.txt', paths: null }, ctx)
    expect(r2.success).toBe(true)
    expect(fs.existsSync(f2)).toBe(false)

    const r3 = await deleteFileTool.execute({ path: '', paths: ['p3.txt'] }, ctx)
    expect(r3.success).toBe(true)
    expect(fs.existsSync(f3)).toBe(false)

    const r4 = await deleteFileTool.execute({ path: './p4.txt', paths: ['p4.txt', 'p5.txt'] }, ctx)
    expect(r4.success).toBe(true)
    expect(r4.changes).toHaveLength(2)
    expect(fs.existsSync(f4)).toBe(false)
    expect(fs.existsSync(f5)).toBe(false)
  })

  it('handles partial failures (missing file / non-empty directory) while deleting valid files and empty directories in one batch', async () => {
    fs.writeFileSync(path.join(root, 'ok1.txt'), '1', 'utf8')
    fs.writeFileSync(path.join(root, 'ok2.txt'), '2', 'utf8')
    fs.mkdirSync(path.join(root, 'empty-dir'))
    fs.mkdirSync(path.join(root, 'nonempty-dir'))
    fs.writeFileSync(path.join(root, 'nonempty-dir', 'keep.txt'), 'keep', 'utf8')

    const progress = vi.fn()
    const result = await deleteFileTool.execute({
      paths: ['ok1.txt', 'missing.txt', 'nonempty-dir', 'empty-dir', 'ok2.txt'],
    }, { ...ctx, currentToolCallId: 'delete', emitFileBatchProgress: progress })
    expect(progress.mock.calls).toEqual([0, 1, 2, 3, 4].map(processed => [{ toolCallId: 'delete', processed, total: 5 }]))
    expect(result.success).toBe(false)
    expect(moveManyToSystemTrash).toHaveBeenCalledTimes(1)
    expect(vi.mocked(moveManyToSystemTrash).mock.calls[0][0]).toHaveLength(2)
    expect(result.changes).toHaveLength(3)
    expect(deletedDirectoryRecords).toHaveLength(1)
    expect(fs.existsSync(path.join(root, 'empty-dir'))).toBe(false)
    expect(fs.existsSync(path.join(root, 'nonempty-dir', 'keep.txt'))).toBe(true)
    expect(result.metadata).toMatchObject({
      batch: true,
      batchStatus: 'partial_success',
      succeededCount: 3,
      failedCount: 2,
    })
    const parsed = JSON.parse(result.output) as { files: Array<{ path: string; success: boolean; fileMutationApplied?: boolean }> }
    expect(parsed.files.map(item => [item.path, item.success, item.fileMutationApplied])).toEqual([
      ['ok1.txt', true, true],
      ['missing.txt', false, false],
      ['nonempty-dir', false, false],
      ['empty-dir', true, true],
      ['ok2.txt', true, true],
    ])
  })

  it('removes a single empty directory atomically, removes nested empty dirs deepest-first, and protects workspace root / .git / non-empty dirs', async () => {
    const empty = path.join(root, 'single-empty')
    fs.mkdirSync(empty)
    const singleResult = await deleteFileTool.execute({ path: 'single-empty' }, ctx)
    expect(singleResult.success).toBe(true)
    expect(singleResult.output).toBe('Removed empty directory: single-empty')
    expect(singleResult.change).toMatchObject({ entryType: 'directory', kind: 'delete', displayPath: 'single-empty' })
    expect(fs.existsSync(empty)).toBe(false)
    expect(moveToSystemTrash).not.toHaveBeenCalled()

    // Nested empty directories supplied parent-before-child must succeed in one batch.
    fs.mkdirSync(path.join(root, 'parent', 'child'), { recursive: true })
    const nestedResult = await deleteFileTool.execute({ paths: ['parent', 'parent/child'] }, ctx)
    expect(nestedResult.success).toBe(true)
    expect(fs.existsSync(path.join(root, 'parent'))).toBe(false)

    // Non-empty directory, workspace root, and .git must be refused.
    fs.mkdirSync(path.join(root, 'has-file'))
    fs.writeFileSync(path.join(root, 'has-file', 'a.txt'), 'keep', 'utf8')
    const nonEmpty = await deleteFileTool.execute({ path: 'has-file' }, ctx)
    expect(nonEmpty.success).toBe(false)
    expect(nonEmpty.output).toContain('目录非空')
    expect(fs.existsSync(path.join(root, 'has-file', 'a.txt'))).toBe(true)

    const rootResult = await deleteFileTool.execute({ path: '.' }, ctx)
    expect(rootResult.success).toBe(false)
    expect(fs.existsSync(root)).toBe(true)

    fs.mkdirSync(path.join(root, '.git'))
    const gitResult = await deleteFileTool.execute({ path: '.git' }, ctx)
    expect(gitResult.success).toBe(false)
    expect(fs.existsSync(path.join(root, '.git'))).toBe(true)
  })

  it.skipIf(process.platform !== 'win32')('refuses deleting directory junctions without touching the junction or its target', async () => {
    const targetDir = path.join(root, 'target-dir')
    const protectedFile = path.join(targetDir, 'keep.txt')
    fs.mkdirSync(targetDir)
    fs.writeFileSync(protectedFile, 'safe', 'utf8')
    const junction = path.join(root, 'link-dir')
    fs.symlinkSync(targetDir, junction, 'junction')

    const res = await deleteFileTool.execute({ path: 'link-dir' }, ctx)
    expect(res.success).toBe(false)
    expect(fs.existsSync(junction)).toBe(true)
    expect(fs.readFileSync(protectedFile, 'utf8')).toBe('safe')
  })

  it('still records changes for files already moved off disk when batch trash throws mid-way', async () => {
    const f1 = path.join(root, 'gone.txt')
    const f2 = path.join(root, 'stays.txt')
    fs.writeFileSync(f1, '1', 'utf8')
    fs.writeFileSync(f2, '2', 'utf8')

    vi.mocked(moveManyToSystemTrash).mockImplementationOnce(async ([first]) => {
      fs.renameSync(first, `${first}.trashed`)
      throw new Error('Move to recycle bin timed out after 30000ms')
    })

    const result = await deleteFileTool.execute({ paths: ['gone.txt', 'stays.txt'] }, ctx)
    expect(result.success).toBe(false)
    expect(result.changes).toHaveLength(1)
    expect(records).toHaveLength(1)
    expect(result.metadata).toMatchObject({
      batchStatus: 'partial_success',
      succeededCount: 1,
      failedCount: 1,
    })
  })

  it('computes bounded trash timeouts for single and batch operations', () => {
    expect(computeTrashTimeoutMs(1)).toBe(30_000)
    expect(computeTrashTimeoutMs(10)).toBe(30_000)
    expect(computeTrashTimeoutMs(50)).toBe(100_000)
    expect(computeTrashTimeoutMs(200)).toBe(180_000)
    expect(computeTrashTimeoutMs(5, 45_000)).toBe(45_000)
  })

  it.skipIf(process.platform !== 'win32')('moves multiple real files (including spaces, quotes, $, backticks, emoji, CJK) and unlinks directory junctions safely', async () => {
    const actualTrash = await vi.importActual<typeof import('../trash.js')>('../trash.js')
    const realFiles = [
      'a.lock',
      'b.lock',
      'space name.txt',
      "quote's.txt",
      'price-$100`tick.txt',
      '中文文件😀.json',
    ].map(name => path.join(root, name))
    for (const file of realFiles) fs.writeFileSync(file, 'trash-e2e', 'utf8')

    // Junction pointing to a real directory whose contents MUST remain intact.
    const realTargetDir = path.join(root, 'junction-target')
    const protectedFile = path.join(realTargetDir, 'keep-me.txt')
    fs.mkdirSync(realTargetDir, { recursive: true })
    fs.writeFileSync(protectedFile, 'must-survive', 'utf8')
    const junctionPath = path.join(root, 'dir-junction')
    fs.symlinkSync(realTargetDir, junctionPath, 'junction')

    const results = await actualTrash.moveManyToSystemTrash([...realFiles, junctionPath])
    expect(results).toHaveLength(realFiles.length + 1)
    expect(results.every(item => item.ok)).toBe(true)
    expect(realFiles.filter(file => fs.existsSync(file))).toEqual([])
    expect(fs.existsSync(junctionPath)).toBe(false)
    expect(fs.readFileSync(protectedFile, 'utf8')).toBe('must-survive')
  }, 30_000)
})
