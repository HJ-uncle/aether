import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StreamingPorcelainV2Parser } from '../status-stream'
import { fillUntrackedStats } from '../status-stats'

vi.mock('../../fs/file-service', () => ({
  assertAllowed: (p: string) => path.resolve(p)
}))

import { status as gitStatus } from '../git-service'

function createRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'aether-git-stream-'))
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  writeFileSync(path.join(dir, 'tracked.txt'), 'line1\nline2\n')
  execFileSync('git', ['add', 'tracked.txt'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
  return dir
}

describe('Main Git streaming status & fallback', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('parses multi-chunk UTF-8 porcelain v2 -z with renames and stops at entryLimit', () => {
    const parser = new StreamingPorcelainV2Parser(() => true, 2)
    const raw =
      '# branch.oid 1234567890\0' +
      '# branch.head main\0' +
      '# branch.upstream origin/main\0' +
      '# branch.ab +2 -1\0' +
      '# stash 3\0' +
      '2 R. N... 100644 100644 100644 aaa bbb R100 中文 新路径.txt\0中文 旧路径.txt\0' +
      '? file-a.txt\0' +
      '? file-b.txt\0'
    const buf = Buffer.from(raw, 'utf8')
    let stopped = false
    for (let i = 0; i < buf.length; i += 7) {
      if (!parser.pushChunk(buf.subarray(i, i + 7))) {
        stopped = true
        break
      }
    }
    const res = parser.finish()
    expect(stopped).toBe(true)
    expect(res.hitEntryLimit).toBe(true)
    expect(res.files).toHaveLength(2)
    expect(res.files[0]).toMatchObject({ path: '中文 新路径.txt', oldPath: '中文 旧路径.txt', stagedChange: 'renamed' })
    expect(res.files[1]).toMatchObject({ path: 'file-a.txt', changeType: 'untracked' })
    expect(res.branchInfo).toEqual({ branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1 })
    expect(res.headOid).toBe('1234567890')
    expect(res.stashCount).toBe(3)
  })

  it('degrades to --untracked-files=normal when untracked files exceed entryLimit while keeping tracked changes', async () => {
    const repo = createRepo()
    dirs.push(repo)
    writeFileSync(path.join(repo, 'tracked.txt'), 'line1\nline2\nline3\n')
    const nmDir = path.join(repo, 'node_modules', 'pkg')
    mkdirSync(nmDir, { recursive: true })
    for (let i = 0; i < 25; i++) {
      writeFileSync(path.join(nmDir, `file-${i}.js`), `export const v = ${i}\n`)
    }

    const res = await gitStatus(repo, { mode: 'complete', entryLimit: 10 })
    expect(res.success).toBe(true)
    expect(res.isRepo).toBe(true)
    expect(res.truncated).toBe(true)
    expect(res.truncatedReason).toBe('entry-limit')
    expect(res.untrackedMode).toBe('normal')
    expect(res.transientTruncation).toBeUndefined()
    expect(res.files?.some((f) => f.path === 'tracked.txt' && f.additions === 1)).toBe(true)
    expect(res.files?.some((f) => f.path === 'node_modules/' && f.changeType === 'untracked')).toBe(true)
  })

  it('marks truncation as transient when .git/index.lock exists', async () => {
    const repo = createRepo()
    dirs.push(repo)
    const nmDir = path.join(repo, 'dist')
    mkdirSync(nmDir, { recursive: true })
    for (let i = 0; i < 15; i++) writeFileSync(path.join(nmDir, `out-${i}.js`), 'x\n')
    const lockPath = path.join(repo, '.git', 'index.lock')
    writeFileSync(lockPath, 'locked')

    const res = await gitStatus(repo, { mode: 'complete', entryLimit: 5 })
    expect(res.success).toBe(true)
    expect(res.truncated).toBe(true)
    expect(res.transientTruncation).toBe(true)
  })

  it('bounds fillUntrackedStats by maxUntrackedFiles and skips collapsed directory markers', async () => {
    const repo = createRepo()
    dirs.push(repo)
    for (let i = 0; i < 10; i++) writeFileSync(path.join(repo, `u-${i}.txt`), 'a\nb\n')
    const files = [
      { path: 'node_modules/', changeType: 'untracked', binary: false, additions: 0, deletions: 0 },
      ...Array.from({ length: 10 }, (_, i) => ({
        path: `u-${i}.txt`,
        changeType: 'untracked',
        binary: false,
        additions: 0,
        deletions: 0
      }))
    ]
    await fillUntrackedStats(repo, files, { maxUntrackedFiles: 3, maxUntrackedMs: 5000 })
    expect(files[0].additions).toBe(0)
    const counted = files.slice(1).filter((f) => f.additions === 2)
    expect(counted).toHaveLength(3)
  })
})
