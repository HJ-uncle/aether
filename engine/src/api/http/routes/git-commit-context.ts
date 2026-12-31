import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { GitRun } from './git-contracts.js'
import { resolveGitPath, type GitWorkspace } from './git-workspace.js'

const LIMIT = 12_000
const DIFF = ['--literal-pathspecs', '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv',
  '--no-color', '--no-renames', '--submodule=short', '--ignore-submodules=dirty']

type Change = {
  file: string
  status: string
  additions?: number
  deletions?: number
  metadataOnly?: boolean
}

// Raw records and numstat share the same Git invocation. With renames disabled,
// both use one NUL-terminated path, even for spaces, tabs and non-ASCII names.
function changes(raw: string): Change[] {
  const records = raw.split('\0')
  const files = new Map<string, Change>()
  let i = 0
  while (records[i]?.startsWith(':')) {
    const [oldMode, newMode, , , status] = records[i++].slice(1).split(' ')
    const file = records[i++]
    if (!file || !status) throw new Error('无法解析 Git 变更清单')
    if (status === 'U') throw new Error('请先解决合并冲突，再生成提交信息。')
    files.set(file, { file, status, metadataOnly: [oldMode, newMode].some(mode => mode === '160000' || mode === '120000') })
  }
  for (; i < records.length && records[i]; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(records[i])
    const item = match && files.get(match[3])
    if (!match || !item) throw new Error('无法解析 Git 行数统计')
    if (match[1] === '-') item.metadataOnly = true
    else {
      item.additions = Number(match[1])
      item.deletions = Number(match[2])
    }
  }
  return [...files.values()]
}

function lineCount(item: Change): number {
  return (item.additions ?? 0) + (item.deletions ?? 0)
}

function priority(item: Change): number {
  const { file } = item
  if (/(^|\/)(dist|build|vendor|generated|coverage|node_modules)\/|(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|go\.sum)$|\.(?:lock|map|snap)$|\.(?:min|generated|gen|pb)\./i.test(file)) return 2
  const secondary = /(?:^|\/)(?:tests?|__tests__|fixtures|e2e)\/|\.(?:spec|test)\.|\.(?:md|rst|txt)$/i
  return lineCount(item) > 1500 || secondary.test(file) ? 1 : 0
}

// Give each area one slot before taking a second file from a large directory.
function representative(files: Change[]): Change[] {
  const groups = new Map<string, number>()
  return files.map(item => {
    const rank = priority(item)
    const group = `${rank}:${path.posix.dirname(item.file)}`
    const turn = groups.get(group) ?? 0
    groups.set(group, turn + 1)
    return { item, rank, turn }
  }).sort((a, b) => a.rank - b.rank || a.turn - b.turn).map(entry => entry.item)
}

function label(file: string): string {
  return /[\x00-\x1f\x7f]/.test(file) ? JSON.stringify(file) : file
}

function summary(files: Change[], staged: boolean): string {
  const names = [], stats = []
  let size = 0
  for (const item of files) {
    const file = label(item.file)
    const line = `${item.status}\t${file}`
    const stat = item.status === '?' ? '' : `${item.additions ?? '-'}\t${item.deletions ?? '-'}\t${file}`
    size += line.length + stat.length + 2
    if (size > 4600) break
    names.push(line)
    if (stat) stats.push(stat)
  }
  const parts = [`【${staged ? '暂存区' : ''}文件状态】\n${names.join('\n')}`]
  if (stats.length) parts.push(`【逐文件行数】\n${stats.join('\n')}`)
  if (files.length > 30 || names.length < files.length) {
    const areas = new Map<string, number>()
    let additions = 0, deletions = 0, untracked = 0
    for (const { file, status, additions: add, deletions: del } of files) {
      if (status === '?') untracked++
      additions += add ?? 0
      deletions += del ?? 0
      const dir = path.posix.dirname(file).split('/').slice(0, 2).join('/')
      areas.set(dir, (areas.get(dir) ?? 0) + 1)
    }
    const top = [...areas].sort((a, b) => b[1] - a[1]).slice(0, 10)
    parts.push(`【范围】共 ${files.length} 个文件，列出 ${names.length} 个。已跟踪文本 +${additions} -${deletions}，未跟踪 ${untracked} 个。主要目录：` +
      top.map(([dir, count]) => `${label(dir).slice(0, 64)} (${count})`).join('、'))
  }
  return parts.join('\n\n')
}

async function preview(repo: GitWorkspace, file: string): Promise<string> {
  repo.assertBinding?.()
  const absolute = await resolveGitPath(repo, file)
  // Never follow a link for a new-file preview, even to another file in the project.
  if (path.relative(path.resolve(repo.cwd, file), absolute)) return ''
  const stat = await fs.lstat(absolute)
  if (!stat.isFile()) return ''
  const handle = await fs.open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error('新文件已变化，请重试')
    const data = Buffer.alloc(4096)
    const { bytesRead } = await handle.read(data, 0, data.length, 0)
    if (!bytesRead || data.subarray(0, bytesRead).includes(0)) return ''
    return data.toString('utf8', 0, bytesRead).replace(/^/gm, '+')
  } finally { await handle.close() }
}

async function snippets(run: GitRun, repo: GitWorkspace, files: Change[], staged: boolean): Promise<string[]> {
  const limit = files.length <= 5 ? 5 : files.length <= 30 ? 10 : files.length <= 100 ? 14 : 18
  const samples = files.filter(item => !item.metadataOnly && (item.status === '?' ||
    (lineCount(item) > 0 && lineCount(item) <= 10_000))).slice(0, limit)
  const tracked = samples.filter(item => item.status !== '?')
  const patches = new Map<string, string>()
  if (tracked.length) {
    // Limit both the command line and the amount of patch output requested.
    const paths: string[] = []
    let length = 0
    for (const { file } of tracked) {
      length += file.length + 3
      if (length > 16000) break
      await resolveGitPath(repo, file)
      paths.push(file)
    }
    if (paths.length) {
      const raw = await run(repo, [...DIFF, ...(staged ? ['--cached'] : []), '--src-prefix=a/', '--dst-prefix=b/',
        files.length <= 5 ? '--unified=3' : '--unified=1', '--', ...paths]).catch(error => {
        if (error?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error
        return '' // Keep the validated name/status and stats for oversized patches.
      })
      for (const patch of raw.split(/^diff --git /m)) {
        const header = patch.indexOf('\n')
        const hunk = patch.indexOf('\n@@ ')
        if (hunk >= 0) patches.set(patch.slice(0, header), patch.slice(hunk + 1, hunk + 1 + LIMIT).trimEnd())
      }
    }
  }
  const unique = new Set<string>()
  const normal: string[] = [], formatting: string[] = []
  for (const sample of samples) {
    const { file, status } = sample
    const text = status === '?' ? await preview(repo, file) : patches.get(`a/${file} b/${file}`)
    if (!text) continue
    const edits = text.split('\n').filter(line => /^[+-]/.test(line))
    const key = edits.join('\n')
    if (!key || unique.has(key)) continue
    unique.add(key)
    const side = (sign: string) => edits.filter(line => line.startsWith(sign)).map(line => line.slice(1)).join('').replace(/\s/g, '')
    const piece = `diff ${label(file)}\n${text}`
    if (side('+') === side('-')) formatting.push(piece.slice(0, 240))
    else normal.push(priority(sample) === 2 ? piece.slice(0, 240) : piece)
  }
  return normal.concat(formatting)
}

export async function suggestCommitMessage(run: GitRun, workspace: GitWorkspace) {
  if (!workspace.repository) throw new Error('当前工作区不是 Git 仓库')
  const repo = { ...workspace, cwd: workspace.repository.workTree }
  const collect = async (cached: boolean) => changes(await run(repo, [...DIFF, ...(cached ? ['--cached'] : []), '--raw', '--numstat', '-z', '--']))
  let files = await collect(true)
  const staged = files.length > 0
  if (!staged) {
    files = await collect(false)
    const other = await run(repo, ['ls-files', '--others', '--exclude-standard', '-z', '--'])
    for (const file of other.split('\0')) if (file) files.push({ file, status: '?' })
  }
  if (!files.length) return { success: false, error: '暂存区与工作区都没有可总结的改动。' }
  const ranked = representative(files)
  let aiContext = summary(ranked, staged)
  const pieces = await snippets(run, repo, ranked, staged)
  if (pieces.length) {
    aiContext += '\n\n【diff 片段】'
    // Redistribute unused space from short edits rather than truncating the middle files.
    const budget = LIMIT - aiContext.length - pieces.length * 2
    let remaining = budget
    const ordered = pieces.slice().sort((a, b) => a.length - b.length)
    let cap = budget
    for (const [i, text] of ordered.entries()) {
      cap = Math.floor(remaining / (ordered.length - i))
      if (text.length >= cap) break
      remaining -= text.length
    }
    for (const text of pieces) aiContext += '\n\n' + (text.length <= cap ? text : text.slice(0, cap - 1) + '…')
  }
  repo.assertBinding?.()
  return { success: true, message: `更新${staged ? '暂存区' : '工作区'} ${files.length} 个文件`, aiContext }
}
