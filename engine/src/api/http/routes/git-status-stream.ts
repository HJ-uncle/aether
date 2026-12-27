import { existsSync } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { StatusStatFile } from './git-status-stats.js'

/** 默认单次完整 status 条目上限，超出即提前中止子进程并自动降级为 `--untracked-files=normal`。 */
export const DEFAULT_STATUS_ENTRY_LIMIT = 5_000

/** 单次本地 git 调用超时 */
export const GIT_TIMEOUT_MS = 30_000
/** 远端网络 git 调用超时（fetch/pull/push/clone/ls-remote） */
export const GIT_REMOTE_TIMEOUT_MS = 120_000

const GIT_LOCK_MAX_ATTEMPTS = 6
const GIT_LOCK_RETRY_BASE_MS = 50
const REMOTE_SUBCOMMANDS = new Set(['fetch', 'pull', 'push', 'clone', 'ls-remote'])
const TRANSIENT_LOCK_PATTERN = /index\.lock|Another git process seems to be running|Unable to create '[^']*\.lock': File exists|cannot lock ref/i

const GIT_USER_HOOK_SUBCOMMANDS = new Set([
  'commit',
  'push',
  'merge',
  'rebase',
  'cherry-pick',
  'checkout',
  'switch',
  'pull',
  'am'
])

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path'
])

function nullGitHooksPath(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'NUL' : '/dev/null'
}

export function resolveEngineGitSubcommand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (!token) continue
    if (token === '--') return undefined
    if (GIT_GLOBAL_VALUE_FLAGS.has(token)) {
      i += 1
      continue
    }
    if (token.startsWith('-')) continue
    return token.toLowerCase()
  }
  return undefined
}

function hasExplicitConfig(args: readonly string[], key: string): boolean {
  const prefix = `${key.toLowerCase()}=`
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (token === '--') break
    if (token === '-c' && i + 1 < args.length) {
      if (args[i + 1].toLowerCase().startsWith(prefix)) return true
      i += 1
      continue
    }
    if (token.startsWith('-c') && token.length > 2) {
      if (token.slice(2).toLowerCase().startsWith(prefix)) return true
    }
  }
  return false
}

/** 与主进程 git-security.ts 对齐：所有命令加 safe.bareRepository=explicit，非用户显式写钩子命令禁用 hooks 与 fsmonitor。 */
export function hardenEngineGitArgs(args: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  const prefix: string[] = []
  const subcommand = resolveEngineGitSubcommand(args)
  const allowHooks = Boolean(subcommand && GIT_USER_HOOK_SUBCOMMANDS.has(subcommand))

  if (!hasExplicitConfig(args, 'safe.bareRepository')) {
    prefix.push('-c', 'safe.bareRepository=explicit')
  }
  if (!allowHooks) {
    if (!hasExplicitConfig(args, 'core.hooksPath')) {
      prefix.push('-c', `core.hooksPath=${nullGitHooksPath(platform)}`)
    }
    if (!hasExplicitConfig(args, 'core.fsmonitor')) {
      prefix.push('-c', 'core.fsmonitor=false')
    }
  }
  return prefix.length ? [...prefix, ...args] : [...args]
}

/** 按子命令区分本地(30s)与远端网络(120s)超时 */
export function gitCommandTimeoutMs(args: readonly string[]): number {
  const subcommand = resolveEngineGitSubcommand(args)
  return subcommand && REMOTE_SUBCOMMANDS.has(subcommand) ? GIT_REMOTE_TIMEOUT_MS : GIT_TIMEOUT_MS
}

function errorText(error: unknown): string {
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    const err = error as { stderr?: unknown; message?: unknown }
    if (typeof err.stderr === 'string' && err.stderr.trim()) return err.stderr
    if (typeof err.message === 'string' && err.message.trim()) return err.message
  }
  return ''
}

export function isTransientGitLockError(error: unknown): boolean {
  const err = error as { killed?: boolean; code?: unknown } | null
  if (err?.killed || err?.code === 'ABORT_ERR' || err?.code === 'ETIMEDOUT' || err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return false
  }
  return TRANSIENT_LOCK_PATTERN.test(errorText(error))
}

/** 遇到瞬态 index.lock / cannot lock ref 时按二次退避重试 */
export async function withGitLockRetry<T>(
  fn: () => Promise<T>,
  options?: { maxAttempts?: number; baseDelayMs?: number }
): Promise<T> {
  const maxAttempts = options?.maxAttempts ?? GIT_LOCK_MAX_ATTEMPTS
  const baseDelayMs = options?.baseDelayMs ?? GIT_LOCK_RETRY_BASE_MS
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (error) {
      if (attempt >= maxAttempts || !isTransientGitLockError(error)) throw error
      const delayMs = attempt * attempt * baseDelayMs
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}

/** 零子进程检查 .git/index.lock 是否存在 */
export function isGitIndexLocked(gitDir: string | undefined): boolean {
  if (!gitDir) return false
  try {
    return existsSync(path.join(gitDir, 'index.lock'))
  } catch {
    return false
  }
}

export interface EngineParsedStatusFile extends StatusStatFile {
  staged: boolean
  stagedChange: string | null
  unstagedChange: string | null
  oldPath?: string
  conflict?: boolean
}

export interface EngineBranchInfo {
  branch: string
  upstream: string | null
  ahead: number | null
  behind: number | null
}

export interface StreamingPorcelainV1Result {
  files: EngineParsedStatusFile[]
  branch: string
  branchInfo: EngineBranchInfo
  hitEntryLimit: boolean
}

const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

function mapV1Change(code: string): string | null {
  switch (code) {
    case 'A': return 'added'
    case 'D': return 'deleted'
    case 'R': return 'renamed'
    case 'C': return 'copied'
    case '?': return 'untracked'
    case ' ': return null
    default: return 'modified'
  }
}

/** 解析 `## <branch>...<upstream> [ahead N, behind M]` 头行 */
export function parsePorcelainV1BranchHeader(header: string): { branch: string; branchInfo: EngineBranchInfo } {
  const raw = header.startsWith('## ') ? header.slice(3) : header.replace(/^##\s*/, '')
  if (!raw || raw.startsWith('HEAD (no branch)')) {
    return {
      branch: '',
      branchInfo: { branch: 'HEAD', upstream: null, ahead: null, behind: null }
    }
  }
  const normalized = raw.replace(/^No commits yet on /, '').replace(/^Initial commit on /, '')
  const dots = normalized.indexOf('...')
  if (dots < 0) {
    const branch = normalized.split(' ')[0] || ''
    return {
      branch,
      branchInfo: { branch: branch || 'HEAD', upstream: null, ahead: null, behind: null }
    }
  }
  const branch = normalized.slice(0, dots)
  const rest = normalized.slice(dots + 3)
  const bracketStart = rest.indexOf(' [')
  const upstream = (bracketStart >= 0 ? rest.slice(0, bracketStart) : rest).trim() || null
  let ahead: number | null = upstream ? 0 : null
  let behind: number | null = upstream ? 0 : null
  if (bracketStart >= 0) {
    const inside = rest.slice(bracketStart + 2, rest.endsWith(']') ? -1 : undefined)
    const aheadMatch = /ahead (\d+)/.exec(inside)
    const behindMatch = /behind (\d+)/.exec(inside)
    if (aheadMatch) ahead = Number(aheadMatch[1])
    if (behindMatch) behind = Number(behindMatch[1])
  }
  return {
    branch,
    branchInfo: { branch: branch || 'HEAD', upstream, ahead, behind }
  }
}

/**
 * 增量流式解析 `git status --porcelain=v1 -z --branch ...` 输出。
 * - 支持跨 chunk 多字节 UTF-8 与 `R`/`C` 双 NUL 路径；
 * - 文件条目达到 `entryLimit`（>0）时返回 `false` 立即中止子进程。
 */
export class StreamingPorcelainV1Parser {
  private readonly decoder = new StringDecoder('utf8')
  private remainder = ''
  private pendingRename: { code: string; filePath: string } | null = null
  private header = ''
  private hitEntryLimit = false
  private readonly files: EngineParsedStatusFile[] = []

  constructor(
    private readonly normalizePath: (filePath: string) => string | undefined,
    private readonly entryLimit: number = DEFAULT_STATUS_ENTRY_LIMIT
  ) {}

  pushChunk(chunk: Buffer): boolean {
    if (this.hitEntryLimit) return false
    const text = this.remainder + this.decoder.write(chunk)
    return this.consume(text)
  }

  finish(): StreamingPorcelainV1Result {
    const tail = this.remainder + this.decoder.end()
    this.remainder = ''
    if (tail && !this.hitEntryLimit) {
      this.processToken(tail)
    }
    const { branch, branchInfo } = parsePorcelainV1BranchHeader(this.header)
    return {
      files: this.files,
      branch,
      branchInfo,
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
      const { code, filePath } = this.pendingRename
      this.pendingRename = null
      return this.appendEntry(code, filePath, token || undefined)
    }
    if (!token) return true
    if (token.startsWith('##')) {
      this.header = token
      return true
    }
    const code = token.slice(0, 2)
    const filePath = token.slice(3)
    if (!filePath) return true
    if (/[RC]/.test(code)) {
      this.pendingRename = { code, filePath }
      return true
    }
    return this.appendEntry(code, filePath, undefined)
  }

  private appendEntry(code: string, rawPath: string, rawOldPath: string | undefined): boolean {
    const isDirMarker = rawPath.endsWith('/')
    const normalized = this.normalizePath(isDirMarker ? rawPath.slice(0, -1) : rawPath)
    if (!normalized) return true
    const finalPath = isDirMarker ? `${normalized}/` : normalized
    const normalizedOld = rawOldPath ? this.normalizePath(rawOldPath) : undefined
    const conflict = CONFLICT_CODES.has(code)
    const stagedChange = conflict || code[0] === '?' ? null : mapV1Change(code[0])
    const unstagedChange = conflict
      ? (mapV1Change(code[1]) ?? mapV1Change(code[0]) ?? 'modified')
      : mapV1Change(code[1])
    if (this.entryLimit > 0 && this.files.length >= this.entryLimit) {
      this.hitEntryLimit = true
      return false
    }
    this.files.push({
      path: finalPath,
      ...(conflict ? { conflict: true } : {}),
      ...(normalizedOld ? { oldPath: normalizedOld } : {}),
      changeType: unstagedChange ?? stagedChange ?? 'modified',
      staged: stagedChange !== null,
      stagedChange,
      unstagedChange,
      binary: false,
      additions: 0,
      deletions: 0
    })
    return true
  }
}
