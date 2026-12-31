/**
 * Git worktree（并行工作树）主进程服务与 porcelain 解析器。
 * - 所有操作统一走 withMainGitOperation（gitCommonDir 级跨进程租约 + repository-supervisor.exe 监督）。
 * - 创建的新工作树自动经 allowRoot 注册工作区白名单（复用 assertSafeWorkspaceRoot 防根目录/系统目录逃逸）。
 * - 列表优先使用 `git worktree list --porcelain -z` 免疫中文/空格路径转义，兼容旧版 Git 退化模式。
 */
import { tMain } from '../i18n'
import fs from 'node:fs'
import path from 'node:path'
import type {
  GitResult,
  GitWorktreeAddOptions,
  GitWorktreeAddResult,
  GitWorktreeInfo,
  GitWorktreeListResult,
  GitWorktreeRemoveOptions
} from '../../shared/git-types'
import { allowRoot, assertAllowed, assertSafeWorkspaceRoot } from '../fs/file-service'
import { mainGitProcessScope, withMainGitOperation } from './git-operation'
import { recordGitOutput } from './git-output-log'
import { gitProcessEnvironment, resolveGitExecutable } from './git-resolver'
import { hardenGitArgs } from './git-security'
import { gitCommandTimeoutMs, withGitLockRetry } from './git-retry'

const WORKTREE_MAX_BUFFER = 4 * 1024 * 1024

function normalizePathForCompare(rawPath: string): string {
  const resolved = path.resolve(rawPath)
  let canonical = resolved
  try {
    canonical =
      typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(resolved)
        : fs.realpathSync(resolved)
  } catch {
    // 路径可能已被删除（prunable）或尚未创建
  }
  const cleaned = canonical.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned
}

function stripHeadsPrefix(ref: string): string {
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
}

/**
 * 解析 `git worktree list --porcelain`（支持 `-z` NUL 分隔与标准换行分隔）。
 *
 * `-z` 模式下每条属性以 `\0` 结尾，记录之间以空行（连续 `\0\0`）分隔；
 * 换行模式下每条属性以 `\n` 结尾，记录之间以空行分隔。
 */
export function parseWorktreePorcelain(
  output: string,
  options?: { nulDelimited?: boolean; currentRoot?: string }
): GitWorktreeInfo[] {
  const nul = options?.nulDelimited ?? output.includes('\0')
  const normalizedCurrent = options?.currentRoot ? normalizePathForCompare(options.currentRoot) : null
  const tokens = nul ? output.split('\0') : output.replace(/\r\n/g, '\n').split('\n')

  const results: GitWorktreeInfo[] = []
  let current: Partial<GitWorktreeInfo> | null = null

  const flush = (): void => {
    if (!current?.path) {
      current = null
      return
    }
    const resolvedPath = path.resolve(current.path)
    const isMain = results.length === 0
    const isCurrent = normalizedCurrent !== null && normalizePathForCompare(resolvedPath) === normalizedCurrent
    results.push({
      path: resolvedPath,
      head: current.head ?? '',
      ...(current.branch ? { branch: current.branch } : {}),
      ...(current.branchRef ? { branchRef: current.branchRef } : {}),
      detached: Boolean(current.detached),
      bare: Boolean(current.bare),
      isMain,
      isCurrent,
      locked: Boolean(current.locked),
      ...(current.lockReason ? { lockReason: current.lockReason } : {}),
      prunable: Boolean(current.prunable),
      ...(current.pruneReason ? { pruneReason: current.pruneReason } : {})
    })
    current = null
  }

  for (const rawLine of tokens) {
    if (!rawLine) {
      flush()
      continue
    }
    if (rawLine.startsWith('worktree ')) {
      flush()
      current = { path: rawLine.slice('worktree '.length) }
      continue
    }
    if (!current) continue
    if (rawLine.startsWith('HEAD ')) {
      current.head = rawLine.slice('HEAD '.length).trim()
    } else if (rawLine.startsWith('branch ')) {
      const ref = rawLine.slice('branch '.length).trim()
      current.branchRef = ref
      current.branch = stripHeadsPrefix(ref)
    } else if (rawLine === 'detached') {
      current.detached = true
    } else if (rawLine === 'bare') {
      current.bare = true
    } else if (rawLine === 'locked' || rawLine.startsWith('locked ')) {
      current.locked = true
      const reason = rawLine.slice('locked'.length).trim()
      if (reason) current.lockReason = reason
    } else if (rawLine === 'prunable' || rawLine.startsWith('prunable ')) {
      current.prunable = true
      const reason = rawLine.slice('prunable'.length).trim()
      if (reason) current.pruneReason = reason
    }
  }
  flush()
  return results
}

function sanitizeWorktreeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'worktree'
}

/** 在仓库兄弟目录 `.worktrees/<repo>-<slug>` 下推导不冲突的默认工作树路径 */
export function deriveDefaultWorktreePath(repoRoot: string, hint: string): string {
  const resolvedRoot = path.resolve(repoRoot)
  const parent = path.dirname(resolvedRoot)
  const repoName = sanitizeWorktreeSlug(path.basename(resolvedRoot))
  const slug = sanitizeWorktreeSlug(hint)
  const container = path.join(parent, '.worktrees')
  let candidate = path.join(container, `${repoName}-${slug}`)
  let suffix = 2
  while (fs.existsSync(candidate)) {
    candidate = path.join(container, `${repoName}-${slug}-${suffix}`)
    suffix += 1
  }
  return candidate
}

/** 校验工作树创建目标路径：必须为绝对路径、非根目录/系统目录、非 .git 内部且非已存在非空目录 */
export function validateWorktreeTargetPath(repoRoot: string, rawTarget: string): string {
  if (typeof rawTarget !== 'string' || !rawTarget.trim() || rawTarget.includes('\0') || !path.isAbsolute(rawTarget)) {
    throw new Error(tMain('gitWt.invalidTarget'))
  }
  const resolved = path.resolve(rawTarget)
  assertSafeWorkspaceRoot(resolved)

  const gitMeta = path.join(path.resolve(repoRoot), '.git')
  const relToGit = path.relative(gitMeta, resolved)
  if (relToGit === '' || (!relToGit.startsWith('..') && !path.isAbsolute(relToGit))) {
    throw new Error(tMain('gitWt.insideGitDir'))
  }

  if (fs.existsSync(resolved)) {
    const stat = fs.lstatSync(resolved)
    if (!stat.isDirectory()) {
      throw new Error(tMain('gitWt.targetNotDir'))
    }
    if (fs.readdirSync(resolved).length > 0) {
      throw new Error(tMain('gitWt.targetNotEmpty'))
    }
  }
  return resolved
}

function toGitErrorText(error: unknown): string {
  const err = error as { stderr?: string; stdout?: string; message?: string } | null
  const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : ''
  if (stderr) return stderr
  if (typeof err?.message === 'string' && err.message) return err.message
  return String(error)
}

function toFriendlyWorktreeError(error: unknown): string {
  const raw = toGitErrorText(error)
  if (/already checked out at|already used by worktree/i.test(raw)) {
    return tMain('gitWt.branchCheckedOut')
  }
  if (/already exists/i.test(raw) && /branch/i.test(raw)) {
    return tMain('gitWt.branchExists')
  }
  if (/contains modified or untracked files/i.test(raw)) {
    return tMain('gitWt.dirty')
  }
  if (/is locked/i.test(raw)) {
    return tMain('gitWt.locked')
  }
  if (/is a main working tree/i.test(raw)) {
    return tMain('gitWt.mainCannotRemove')
  }
  if (/not a valid object name|invalid reference/i.test(raw)) {
    return tMain('gitWt.refNotFound')
  }
  return raw
}

async function runWorktreeGit(cwd: string, args: string[]): Promise<string> {
  const executable = resolveGitExecutable()
  const startedAt = Date.now()
  try {
    const stdout = await withGitLockRetry(() =>
      mainGitProcessScope().run(executable, hardenGitArgs(args, { allowHooks: false }), {
        cwd,
        env: gitProcessEnvironment(),
        timeoutMs: gitCommandTimeoutMs(args),
        maxBytes: WORKTREE_MAX_BUFFER
      })
    )
    recordGitOutput({ cwd, args, durationMs: Date.now() - startedAt, ok: true })
    return stdout
  } catch (error) {
    recordGitOutput({
      cwd,
      args,
      durationMs: Date.now() - startedAt,
      ok: false,
      stderr: toGitErrorText(error)
    })
    throw error
  }
}

async function resolveToplevel(cwd: string): Promise<string> {
  const raw = (await runWorktreeGit(cwd, ['rev-parse', '--show-toplevel'])).trim()
  return raw ? path.resolve(raw) : path.resolve(cwd)
}

async function listWorktreesRaw(cwd: string, currentRoot: string): Promise<GitWorktreeInfo[]> {
  try {
    const out = await runWorktreeGit(cwd, ['worktree', 'list', '--porcelain', '-z'])
    return parseWorktreePorcelain(out, { nulDelimited: true, currentRoot })
  } catch (error) {
    const msg = toGitErrorText(error)
    if (!/unknown switch|unknown option|usage:\s*git worktree/i.test(msg)) throw error
    const fallbackOut = await runWorktreeGit(cwd, ['-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain'])
    return parseWorktreePorcelain(fallbackOut, { nulDelimited: false, currentRoot })
  }
}

/** 列出当前仓库关联的全部工作树 */
export async function listWorktrees(cwd: string): Promise<GitWorktreeListResult> {
  return withMainGitOperation(cwd, async () => {
    const root = assertAllowed(cwd)
    try {
      const topLevel = await resolveToplevel(root)
      const worktrees = await listWorktreesRaw(topLevel, topLevel)
      return { success: true, worktrees }
    } catch (error) {
      return { success: false, error: toFriendlyWorktreeError(error) }
    }
  }, true)
}

/** 创建新的并行工作树，成功后自动将目标目录加入工作区白名单 */
export async function addWorktree(
  cwd: string,
  options: GitWorktreeAddOptions
): Promise<GitWorktreeAddResult> {
  return withMainGitOperation(cwd, async () => {
    const root = assertAllowed(cwd)
    try {
      const topLevel = await resolveToplevel(root)
      const branch = options.branch?.trim() || undefined
      const startPoint = options.startPoint?.trim() || undefined
      const createBranch = Boolean(options.createBranch)
      const detach = Boolean(options.detach)

      if (createBranch && !branch) {
        return { success: false, error: tMain('gitWt.branchRequired') }
      }
      if (createBranch && detach) {
        return { success: false, error: tMain('gitWt.branchAndDetach') }
      }
      if (branch && branch.startsWith('-')) {
        return { success: false, error: tMain('gitWt.branchDash') }
      }
      if (startPoint && startPoint.startsWith('-')) {
        return { success: false, error: tMain('gitWt.startDash') }
      }

      const worktreesBefore = await listWorktreesRaw(topLevel, topLevel)
      const mainRoot = worktreesBefore[0]?.path ?? topLevel

      const hint = branch || startPoint || 'detached'
      const rawTarget = options.path?.trim() || deriveDefaultWorktreePath(mainRoot, hint)
      const targetPath = validateWorktreeTargetPath(mainRoot, rawTarget)

      fs.mkdirSync(path.dirname(targetPath), { recursive: true })

      const args: string[] = ['worktree', 'add']
      if (createBranch && branch) {
        args.push('-b', branch)
      } else if (detach) {
        args.push('--detach')
      }
      args.push('--', targetPath)
      if (createBranch) {
        if (startPoint) args.push(startPoint)
      } else if (branch) {
        args.push(branch)
      } else if (startPoint) {
        args.push(startPoint)
      }

      await runWorktreeGit(topLevel, args)
      allowRoot(targetPath)

      const worktreesAfter = await listWorktreesRaw(topLevel, topLevel)
      const normalizedTarget = normalizePathForCompare(targetPath)
      const created = worktreesAfter.find((wt) => normalizePathForCompare(wt.path) === normalizedTarget)
      return {
        success: true,
        path: created?.path ?? targetPath,
        ...(created ? { worktree: created } : {})
      }
    } catch (error) {
      return { success: false, error: toFriendlyWorktreeError(error) }
    }
  })
}

/** 移除指定的并行工作树（禁止移除主工作树、当前工作树或锁定状态的工作树） */
export async function removeWorktree(
  cwd: string,
  worktreePath: string,
  options?: GitWorktreeRemoveOptions
): Promise<GitResult> {
  return withMainGitOperation(cwd, async () => {
    const root = assertAllowed(cwd)
    try {
      if (typeof worktreePath !== 'string' || !worktreePath.trim() || worktreePath.includes('\0')) {
        return { success: false, error: tMain('gitWt.invalidPath') }
      }
      const topLevel = await resolveToplevel(root)
      const list = await listWorktreesRaw(topLevel, topLevel)
      const normalizedTarget = normalizePathForCompare(worktreePath)
      const entry = list.find((wt) => normalizePathForCompare(wt.path) === normalizedTarget)
      if (!entry) {
        return { success: false, error: tMain('gitWt.notFound') }
      }
      if (entry.isMain) {
        return { success: false, error: tMain('gitWt.mainCannotRemove') }
      }
      if (entry.isCurrent) {
        return { success: false, error: tMain('gitWt.cannotRemoveCurrent') }
      }
      if (entry.locked) {
        return { success: false, error: tMain('gitWt.locked') }
      }

      const args = ['worktree', 'remove']
      if (options?.force) args.push('--force')
      args.push('--', entry.path)
      await runWorktreeGit(topLevel, args)
      return { success: true }
    } catch (error) {
      return { success: false, error: toFriendlyWorktreeError(error) }
    }
  })
}

/** 锁定并行工作树，防止被 prune 或误删 */
export async function lockWorktree(
  cwd: string,
  worktreePath: string,
  reason?: string
): Promise<GitResult> {
  return withMainGitOperation(cwd, async () => {
    const root = assertAllowed(cwd)
    try {
      if (typeof worktreePath !== 'string' || !worktreePath.trim() || worktreePath.includes('\0')) {
        return { success: false, error: tMain('gitWt.invalidPath') }
      }
      const topLevel = await resolveToplevel(root)
      const list = await listWorktreesRaw(topLevel, topLevel)
      const normalizedTarget = normalizePathForCompare(worktreePath)
      const entry = list.find((wt) => normalizePathForCompare(wt.path) === normalizedTarget)
      if (!entry) return { success: false, error: tMain('gitWt.notFound') }
      if (entry.isMain) return { success: false, error: tMain('gitWt.mainNoLock') }

      const args = ['worktree', 'lock']
      const cleanReason = reason?.trim()
      if (cleanReason) args.push('--reason', cleanReason)
      args.push('--', entry.path)
      await runWorktreeGit(topLevel, args)
      return { success: true }
    } catch (error) {
      return { success: false, error: toFriendlyWorktreeError(error) }
    }
  })
}

/** 解锁并行工作树 */
export async function unlockWorktree(cwd: string, worktreePath: string): Promise<GitResult> {
  return withMainGitOperation(cwd, async () => {
    const root = assertAllowed(cwd)
    try {
      if (typeof worktreePath !== 'string' || !worktreePath.trim() || worktreePath.includes('\0')) {
        return { success: false, error: tMain('gitWt.invalidPath') }
      }
      const topLevel = await resolveToplevel(root)
      const list = await listWorktreesRaw(topLevel, topLevel)
      const normalizedTarget = normalizePathForCompare(worktreePath)
      const entry = list.find((wt) => normalizePathForCompare(wt.path) === normalizedTarget)
      if (!entry) return { success: false, error: tMain('gitWt.notFound') }
      if (entry.isMain) return { success: false, error: tMain('gitWt.mainNoUnlock') }

      await runWorktreeGit(topLevel, ['worktree', 'unlock', '--', entry.path])
      return { success: true }
    } catch (error) {
      return { success: false, error: toFriendlyWorktreeError(error) }
    }
  })
}

/** 清理已失效（外部删除目录）的 worktree 管理记录 */
export async function pruneWorktrees(cwd: string): Promise<GitResult> {
  return withMainGitOperation(cwd, async () => {
    const root = assertAllowed(cwd)
    try {
      const topLevel = await resolveToplevel(root)
      await runWorktreeGit(topLevel, ['worktree', 'prune'])
      return { success: true }
    } catch (error) {
      return { success: false, error: toFriendlyWorktreeError(error) }
    }
  })
}
