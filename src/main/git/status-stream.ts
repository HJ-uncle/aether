import { existsSync } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { GitBranchInfo, GitChangeType, GitFileChange } from '../../shared/git-types'
import { resolveDotGitDir } from './git-dotgit-watcher'

/** 默认单次完整 status 条目上限，超出即提前终止 git 子进程并降级，避免大仓撑爆内存或触发 maxBytes 报错。 */
export const DEFAULT_STATUS_ENTRY_LIMIT = 5_000

/** porcelain XY 状态码 → 变更类型 */
export function mapPorcelainChangeType(code: string | undefined): GitChangeType | null {
  switch (code) {
    case '.':
    case ' ':
    case undefined:
      return null
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    default:
      return 'modified'
  }
}

/** 零子进程检查仓库是否存在瞬态 .git/index.lock（参考 VS Code isIndexLocked） */
export function isGitIndexLocked(cwd: string): boolean {
  try {
    const dotGit = resolveDotGitDir(cwd)
    if (!dotGit) return false
    return existsSync(path.join(dotGit, 'index.lock'))
  } catch {
    return false
  }
}

export interface StreamingPorcelainV2Result {
  files: GitFileChange[]
  branchInfo: GitBranchInfo
  headOid?: string
  stashCount: number
  hitEntryLimit: boolean
}

/**
 * 增量流式解析 `git status --porcelain=v2 -z --branch --show-stash ...` 输出。
 *
 * - 使用 StringDecoder 正确处理跨 chunk 的多字节 UTF-8 字符；
 * - `-z` 模式下重命名/复制条目 (`2 ...`) 的新路径与原路径由两个连续 NUL 记录表示；
 * - 一旦有效文件数达到 `entryLimit`（>0），`pushChunk` 返回 `false` 通知进程层立即中止子进程。
 */
export class StreamingPorcelainV2Parser {
  private readonly decoder = new StringDecoder('utf8')
  private remainder = ''
  private pendingRename: {
    xy: string
    filePath: string
  } | null = null

  private branchHead = ''
  private branchUpstream: string | null = null
  private branchAhead: number | null = null
  private branchBehind: number | null = null
  private headOid: string | undefined
  private stashCount = 0
  private hitEntryLimit = false
  private readonly files: GitFileChange[] = []

  constructor(
    private readonly isAllowedPath: (relativePath: string | undefined) => boolean,
    private readonly entryLimit: number = DEFAULT_STATUS_ENTRY_LIMIT
  ) {}

  /** 消费一个 stdout Buffer chunk；返回 false 表示已达到条目上限，调用方可立即终止子进程。 */
  pushChunk(chunk: Buffer): boolean {
    if (this.hitEntryLimit) return false
    const text = this.remainder + this.decoder.write(chunk)
    return this.consume(text)
  }

  /** 子进程结束后刷出解码器残余字节并产出解析结果。 */
  finish(): StreamingPorcelainV2Result {
    const tail = this.remainder + this.decoder.end()
    this.remainder = ''
    if (tail && !this.hitEntryLimit) {
      this.processToken(tail)
    }
    const branch = this.branchHead === '(detached)' || !this.branchHead ? 'HEAD' : this.branchHead
    return {
      files: this.files,
      branchInfo: {
        branch,
        upstream: this.branchUpstream,
        ahead: this.branchAhead,
        behind: this.branchBehind
      },
      headOid: this.headOid,
      stashCount: this.stashCount,
      hitEntryLimit: this.hitEntryLimit
    }
  }

  private consume(text: string): boolean {
    let start = 0
    while (true) {
      const nul = text.indexOf('\0', start)
      if (nul < 0) break
      const token = text.slice(start, nul)
      start = nul + 1
      if (!this.processToken(token)) {
        this.remainder = ''
        return false
      }
    }
    this.remainder = text.slice(start)
    return true
  }

  private processToken(token: string): boolean {
    if (this.pendingRename) {
      const { xy, filePath } = this.pendingRename
      this.pendingRename = null
      const oldPath = token || undefined
      if (this.isAllowedPath(filePath)) {
        const stagedChange = mapPorcelainChangeType(xy[0])
        const unstagedChange = mapPorcelainChangeType(xy[1])
        return this.appendFile({
          path: filePath,
          oldPath: oldPath && this.isAllowedPath(oldPath) ? oldPath : undefined,
          changeType: unstagedChange ?? stagedChange ?? 'renamed',
          staged: stagedChange !== null,
          stagedChange,
          unstagedChange,
          binary: false,
          additions: 0,
          deletions: 0
        })
      }
      return true
    }

    if (!token) return true
    const kind = token[0]

    if (kind === '#') {
      this.parseHeader(token)
      return true
    }

    if (kind === '1') {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parsed = splitSpacePrefix(token, 8)
      if (!parsed) return true
      const xy = parsed.fields[1] ?? '..'
      const filePath = parsed.rest
      if (!this.isAllowedPath(filePath)) return true
      const stagedChange = mapPorcelainChangeType(xy[0])
      const unstagedChange = mapPorcelainChangeType(xy[1])
      return this.appendFile({
        path: filePath,
        changeType: unstagedChange ?? stagedChange ?? 'modified',
        staged: stagedChange !== null,
        stagedChange,
        unstagedChange,
        binary: false,
        additions: 0,
        deletions: 0
      })
    }

    if (kind === '2') {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>\0
      const parsed = splitSpacePrefix(token, 9)
      if (!parsed) return true
      const xy = parsed.fields[1] ?? '..'
      this.pendingRename = { xy, filePath: parsed.rest }
      return true
    }

    if (kind === 'u') {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parsed = splitSpacePrefix(token, 10)
      if (!parsed) return true
      const xy = parsed.fields[1] ?? '..'
      const filePath = parsed.rest
      if (!this.isAllowedPath(filePath)) return true
      const changeType = mapPorcelainChangeType(xy[1]) ?? mapPorcelainChangeType(xy[0]) ?? 'modified'
      return this.appendFile({
        path: filePath,
        changeType,
        staged: false,
        stagedChange: null,
        unstagedChange: changeType,
        conflict: true,
        binary: false,
        additions: 0,
        deletions: 0
      })
    }

    if (kind === '?') {
      const filePath = token.slice(2)
      if (!this.isAllowedPath(filePath)) return true
      return this.appendFile({
        path: filePath,
        changeType: 'untracked',
        staged: false,
        stagedChange: null,
        unstagedChange: 'untracked',
        binary: false,
        additions: 0,
        deletions: 0
      })
    }

    return true
  }

  private appendFile(file: GitFileChange): boolean {
    if (this.entryLimit > 0 && this.files.length >= this.entryLimit) {
      this.hitEntryLimit = true
      return false
    }
    this.files.push(file)
    return true
  }

  private parseHeader(line: string): void {
    if (line.startsWith('# branch.oid ')) {
      this.headOid = line.slice('# branch.oid '.length).trim() || undefined
      return
    }
    if (line.startsWith('# branch.head ')) {
      this.branchHead = line.slice('# branch.head '.length).trim()
      return
    }
    if (line.startsWith('# branch.upstream ')) {
      this.branchUpstream = line.slice('# branch.upstream '.length).trim() || null
      return
    }
    if (line.startsWith('# branch.ab ')) {
      const match = /^\+(\d+)\s+-(\d+)/.exec(line.slice('# branch.ab '.length).trim())
      if (match) {
        this.branchAhead = Number(match[1])
        this.branchBehind = Number(match[2])
      }
      return
    }
    if (line.startsWith('# stash ')) {
      const count = Number(line.slice('# stash '.length).trim())
      if (Number.isFinite(count) && count >= 0) this.stashCount = count
    }
  }
}

/** 从 token 头部按单空格切出固定数量的前缀字段，剩余部分原样保留（完整支持路径中的多空格）。 */
function splitSpacePrefix(token: string, count: number): { fields: string[]; rest: string } | null {
  const fields: string[] = []
  let cursor = 0
  for (let i = 0; i < count; i++) {
    const space = token.indexOf(' ', cursor)
    if (space < 0) return null
    fields.push(token.slice(cursor, space))
    cursor = space + 1
  }
  const rest = token.slice(cursor)
  if (!rest) return null
  return { fields, rest }
}
