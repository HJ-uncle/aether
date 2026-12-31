import fs from 'node:fs'
import path from 'node:path'
import type { Tool, AgentContext, ToolResult } from '../../core/agent-context/index.js'
import { workspaceManager } from '../../workspace/index.js'
import { createListingBudget, listDirectoryEntries } from './bounded-listing.js'
import { startFileBatchProgress } from './file-batch-progress.js'
import { readOldSnapshot, commitDeleteChange, ChangeRecordingError } from './change-recorder.js'
import { moveToSystemTrash, moveManyToSystemTrash } from './trash.js'
import { canonicalFilePathSync, withFileLocks } from '../../shared/file-version.js'
import { throwIfAborted } from '../../core/utils/abort.js'
import { ChangeStore } from '../../storage/changes/index.js'
import { captureCreatedDirectories, missingParentDirectories } from '../../storage/changes/directories.js'

// ── list_files ───────────────────────────────────────────────────────────

function missingListedDirectory(error: unknown): error is NodeJS.ErrnoException & { path: string } {
  const cause = error as NodeJS.ErrnoException | null
  return cause?.code === 'ENOENT' && cause.syscall === 'opendir' && typeof cause.path === 'string'
}

/** Stable machine-readable failure codes; keeps metadata.code for compatibility. */
function listFilesErrorInfo(error: unknown): Pick<ToolResult, 'error' | 'metadata'> {
  if (missingListedDirectory(error)) return { error: 'DIRECTORY_NOT_FOUND', metadata: { code: 'DIRECTORY_NOT_FOUND' } }
  const cause = error as NodeJS.ErrnoException | null
  if (cause?.code === 'EACCES' || cause?.code === 'EPERM') return { error: 'PERMISSION_DENIED', metadata: { code: 'PERMISSION_DENIED' } }
  return { error: 'LIST_FILES_FAILED', metadata: { code: 'LIST_FILES_FAILED' } }
}

export const listFilesTool: Tool = {
  name: 'list_files',
  displayName: '列出文件',
  description: '列出目录文件（默认所有绑定工作区，最多 500 项，不跟随符号链接）。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '目标目录，默认工作区根目录' },
      recursive: { type: 'boolean' },
      maxResults: { type: 'integer', minimum: 1, maximum: 2000, description: '最大条目数，默认 500（兼容 limit）' },
      limit: { type: 'integer', minimum: 1, maximum: 2000, description: 'maxResults 的别名' },
      includeSizes: { type: 'boolean', description: '显示文件字节大小，默认 false' },
    },
    required: [],
  },
  async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
    const raw = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as {
      path?: unknown; recursive?: unknown; maxResults?: unknown; limit?: unknown; includeSizes?: unknown
    }
    const dirPath = raw.path === undefined || raw.path === null
      ? '.'
      : typeof raw.path === 'string'
        ? raw.path.trim()
        : raw.path
    if (typeof dirPath !== 'string') {
      return { success: false, output: 'list_files 参数无效：path 必须为字符串' }
    }
    const recursive = raw.recursive === undefined || raw.recursive === null ? false : Boolean(raw.recursive)
    const includeSizes = raw.includeSizes === undefined || raw.includeSizes === null ? false : Boolean(raw.includeSizes)
    // Treat 0 / null placeholders as omitted so all-fields calls can fall back to the sibling alias or default 500.
    const rawMax = raw.maxResults === null || raw.maxResults === 0 ? undefined : raw.maxResults
    const rawLimit = raw.limit === null || raw.limit === 0 ? undefined : raw.limit
    const maxResults = (rawMax ?? rawLimit ?? 500) as number
    try {
      const budget = createListingBudget(maxResults)
      const binding = workspaceManager.bindingReadGuard(ctx)
      const roots = dirPath === '.' || dirPath === '' ? workspaceManager.getPaths(ctx) : [dirPath]
      const sections: string[] = []
      for (const root of roots) {
        throwIfAborted(ctx.signal)
        if (budget.truncated) break
        // Recheck the workspace boundary before starting each filesystem walk.
        const safePath = workspaceManager.resolveReadPathForSnapshot(ctx, binding.snapshot, root)
        let entries: string[]
        try {
          entries = await listDirectoryEntries(safePath, recursive, budget, ctx.signal, includeSizes)
        } catch (error) {
          // Only the session's private root is lazy. Never turn a missing project,
          // a vanished descendant during recursion, or a permissions error into an empty list.
          if (!missingListedDirectory(error) || path.relative(safePath, error.path) !== '' ||
            path.relative(safePath, workspaceManager.getScratchDirectory(ctx)) !== '' ||
            path.relative(safePath, workspaceManager.getPath(ctx)) !== '') throw error
          const selected = workspaceManager.getBoundDirectory(ctx)
          if (selected && path.relative(safePath, selected) === '') throw error
          entries = []
        }
        if (budget.truncated && !entries.length) break // Not inspected completely; the truncation notice explains why.
        const output = entries.length ? entries.join('\n') : 'Directory is empty'
        sections.push(roots.length > 1 ? safePath + ':\n' + output : output)
      }
      throwIfAborted(ctx.signal)
      binding.assertCurrent()
      if (budget.truncated) sections.push('[Listing truncated: ' + budget.reason + '; returned ' + budget.count + ' entries. Specify a narrower directory.]')
      return { success: true, output: sections.join('\n\n') || 'No workspace directories found',
        metadata: { count: budget.count, truncated: budget.truncated, truncationReason: budget.reason } }

    } catch (err) {
      return { success: false, output: err instanceof Error ? err.message : 'Unknown error',
        ...listFilesErrorInfo(err) }
    }
  },
}

// ── delete_file ──────────────────────────────────────────────────────────

const MAX_DELETE_BATCH_SIZE = 200

type DeleteFileArgs = {
  path?: unknown
  paths?: unknown
}

function normalizeDeletePathKey(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function protectedDirectoryRoots(ctx: AgentContext): string[] {
  const roots: string[] = []
  if (typeof workspaceManager.getPaths === 'function') {
    for (const p of workspaceManager.getPaths(ctx)) roots.push(p)
  }
  if (typeof workspaceManager.getBoundDirectory === 'function') {
    const bound = workspaceManager.getBoundDirectory(ctx)
    if (bound) roots.push(bound)
  }
  if (typeof workspaceManager.getScratchDirectory === 'function') {
    roots.push(workspaceManager.getScratchDirectory(ctx))
  }
  if (ctx.cwd) roots.push(ctx.cwd)
  return roots
}

function validateEmptyDirectoryTarget(
  ctx: AgentContext,
  safePath: string,
  canonicalPath: string,
  stat: fs.Stats,
): string | null {
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return 'delete_file 仅支持普通文件或空目录，不支持符号链接'
  }
  // Reject junctions and redirected parent segments: safePath and canonicalPath must agree.
  if (normalizeDeletePathKey(canonicalFilePathSync(safePath)) !== normalizeDeletePathKey(safePath)) {
    return 'delete_file 不支持删除符号链接、Junction 或经重定向解析的目录'
  }
  if (normalizeDeletePathKey(canonicalPath) !== normalizeDeletePathKey(safePath)) {
    return 'delete_file 不支持删除符号链接、Junction 或经重定向解析的目录'
  }
  if (path.dirname(canonicalPath) === canonicalPath) {
    return 'delete_file 禁止删除磁盘或文件系统根目录'
  }
  if (path.basename(canonicalPath).toLowerCase() === '.git') {
    return 'delete_file 禁止删除 .git 目录'
  }
  const targetKey = normalizeDeletePathKey(canonicalPath)
  for (const root of protectedDirectoryRoots(ctx)) {
    try {
      const rootCanonical = canonicalFilePathSync(root)
      if (normalizeDeletePathKey(rootCanonical) === targetKey) {
        return 'delete_file 禁止删除工作区根目录或会话根目录'
      }
    } catch {
      if (normalizeDeletePathKey(root) === targetKey) {
        return 'delete_file 禁止删除工作区根目录或会话根目录'
      }
    }
  }
  return null
}

function formatRemoveEmptyDirError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOTEMPTY' || code === 'EEXIST') {
    return '目录非空，delete_file 仅支持删除普通文件或空目录'
  }
  return err instanceof Error ? err.message : 'Unknown error'
}

async function removeEmptyDirectoryAndRecord(
  ctx: AgentContext,
  requestPath: string,
  canonicalPath: string,
  stat: fs.Stats,
): Promise<Record<string, unknown> | undefined> {
  const identity = {
    path: canonicalPath,
    dev: stat.dev,
    ino: stat.ino,
    birthtimeMs: stat.birthtimeMs,
  }
  // Atomic non-recursive rmdir: OS kernel rejects non-empty dirs with ENOTEMPTY/EEXIST.
  fs.rmdirSync(canonicalPath)
  try {
    const recorded = await new ChangeStore().recordDeletedDirectories(ctx.tenantId, {
      sessionId: ctx.rootSessionId ?? ctx.sessionId,
      turnId: ctx.turnId ?? ctx.parentConversationId ?? ctx.conversationId,
      runId: ctx.rootRunId,
    }, [identity])
    const change = recorded[0]
    return change ? { ...change, displayPath: requestPath, isNew: false } : undefined
  } catch (error) {
    ctx.logger?.warn?.({ err: error }, '[delete_file] 空目录已删除，但改动记录保存失败')
    throw new ChangeRecordingError(error)
  }
}

export const deleteFileTool: Tool = {
  name: 'delete_file',
  displayName: '删除文件',
  description:
    '删除一个或多个普通文件（移入操作系统回收站，可恢复）或空目录（原子非递归移除，可从改动记录撤回重建）；非空目录和符号链接会被拒绝。path（单个）与 paths（批量数组，最多 200 项）二选一，不要同时传入；批量删除优先使用 paths 在单次调用中完成。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '要删除的单个文件或空目录路径（与 paths 二选一）' },
      paths: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_DELETE_BATCH_SIZE,
        items: { type: 'string', minLength: 1 },
        description: `批量删除多个文件或空目录路径（与 path 二选一，最多 ${MAX_DELETE_BATCH_SIZE} 项）`,
      },
    },
  },
  async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
    const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as DeleteFileArgs
    const singlePresent = args.path !== undefined
    const batchPresent = args.paths !== undefined
    // Treat empty placeholders (null / blank string / empty array) as omitted when the sibling field is supplied.
    const singleEmpty = args.path === undefined || args.path === null
      || (typeof args.path === 'string' && !args.path.trim())
    const batchEmpty = args.paths === undefined || args.paths === null
      || (Array.isArray(args.paths) && args.paths.length === 0)
    const hasSingle = !singleEmpty
    const hasBatch = !batchEmpty
    if (!singlePresent && !batchPresent) {
      return { success: false, output: 'delete_file 缺少参数：请提供 path 或 paths' }
    }
    if (!hasSingle && !hasBatch) {
      if (singlePresent && !batchPresent) {
        return { success: false, output: 'delete_file 参数无效：path 必须是非空字符串' }
      }
      if (batchPresent && !singlePresent) {
        return { success: false, output: 'delete_file 参数无效：paths 必须是非空数组' }
      }
      return { success: false, output: 'delete_file 缺少参数：请提供 path 或 paths' }
    }

    if (hasSingle && !hasBatch) {
      const filePath = args.path
      if (typeof filePath !== 'string' || !filePath.trim()) {
        return { success: false, output: 'delete_file 参数无效：path 必须是非空字符串' }
      }
      try {
        const safePath = workspaceManager.resolveSafePath(ctx, filePath)
        return await withFileLocks([safePath], async ([canonicalPath]) => {
          throwIfAborted(ctx.signal)
          // Do not canonicalize a link then delete its target.
          const stat = fs.lstatSync(safePath)
          if (stat.isDirectory() && !stat.isSymbolicLink()) {
            workspaceManager.resolveSafePath(ctx, canonicalPath)
            const invalidReason = validateEmptyDirectoryTarget(ctx, safePath, canonicalPath, stat)
            if (invalidReason) return { success: false, output: invalidReason }
            try {
              const change = await removeEmptyDirectoryAndRecord(ctx, filePath, canonicalPath, stat)
              return { success: true, output: `Removed empty directory: ${filePath}`, ...(change ? { change } : {}) }
            } catch (err) {
              if (err instanceof ChangeRecordingError) throw err
              return { success: false, output: formatRemoveEmptyDirError(err) }
            }
          }
          if (!stat.isFile() || stat.isSymbolicLink()) {
            return { success: false, output: 'delete_file 仅支持普通文件或空目录，不支持符号链接' }
          }
          workspaceManager.resolveSafePath(ctx, canonicalPath)
          const snapshot = await readOldSnapshot(canonicalPath)
          await moveToSystemTrash(canonicalPath, { signal: ctx.signal })
          const change = await commitDeleteChange(ctx, filePath, canonicalPath, snapshot)
          return { success: true, output: `Moved to trash: ${filePath}`, change }
        })
      } catch (err) {
        return {
          success: false, output: err instanceof Error ? err.message : 'Unknown error',
          ...(err instanceof ChangeRecordingError ? { metadata: { fileMutationApplied: true, rollbackAvailable: false } } : {}),
        }
      }
    }

    if (hasSingle && hasBatch && (typeof args.path !== 'string' || !Array.isArray(args.paths))) {
      return { success: false, output: 'delete_file 参数冲突：path 与 paths 不能同时传入' }
    }
    if (!Array.isArray(args.paths) || args.paths.length === 0) {
      return { success: false, output: 'delete_file 参数无效：paths 必须是非空数组' }
    }
    if (args.paths.length > MAX_DELETE_BATCH_SIZE) {
      return { success: false, output: `delete_file 单批最多删除 ${MAX_DELETE_BATCH_SIZE} 个文件，当前传入 ${args.paths.length} 个` }
    }
    const rawPaths: string[] = []
    for (let i = 0; i < args.paths.length; i++) {
      const item = args.paths[i]
      if (typeof item !== 'string' || !item.trim()) {
        return { success: false, output: `delete_file 参数无效：paths[${i}] 必须是非空字符串` }
      }
      rawPaths.push(item)
    }

    try {
      // Preflight workspace boundaries and duplicate targets before deleting anything.
      const resolvedEntries: Array<{ index: number; requestPath: string; safePath: string }> = []
      const seenKeys = new Set<string>()
      for (let i = 0; i < rawPaths.length; i++) {
        const requestPath = rawPaths[i]
        const safePath = workspaceManager.resolveSafePath(ctx, requestPath)
        const key = normalizeDeletePathKey(safePath)
        if (seenKeys.has(key)) {
          return { success: false, output: `delete_file 批量参数包含重复路径：${requestPath}` }
        }
        seenKeys.add(key)
        resolvedEntries.push({ index: i, requestPath, safePath })
      }
      if (hasSingle && hasBatch) {
        // Allow redundant strict-schema fills only when `path` resolves to an entry already in `paths`.
        const redundantSingle = workspaceManager.resolveSafePath(ctx, args.path as string)
        if (!seenKeys.has(normalizeDeletePathKey(redundantSingle))) {
          return { success: false, output: 'delete_file 参数冲突：path 与 paths 不能同时传入' }
        }
      }

      return await withFileLocks(resolvedEntries.map(entry => entry.safePath), async (canonicalPaths) => {
        throwIfAborted(ctx.signal)
        const canonicalSeen = new Set<string>()
        for (let i = 0; i < canonicalPaths.length; i++) {
          const key = normalizeDeletePathKey(canonicalPaths[i])
          if (canonicalSeen.has(key)) {
            return { success: false, output: `delete_file 批量参数包含指向同一目标的重复路径：${resolvedEntries[i].requestPath}` }
          }
          canonicalSeen.add(key)
        }

        type BatchItemReceipt = {
          path: string
          success: boolean
          output?: string
          error?: string
          changeId?: string
          fileMutationApplied?: boolean
        }
        type ValidCandidate = {
          index: number
          requestPath: string
          safePath: string
          canonicalPath: string
          snapshot: Awaited<ReturnType<typeof readOldSnapshot>>
        }

        type ValidEmptyDirCandidate = {
          index: number
          requestPath: string
          safePath: string
          canonicalPath: string
          stat: fs.Stats
        }

        const receipts: BatchItemReceipt[] = new Array(resolvedEntries.length)
        const itemProcessed = startFileBatchProgress(ctx, resolvedEntries.length)
        const recordReceipt = (index: number, receipt: BatchItemReceipt) => {
          receipts[index] = receipt
          itemProcessed()
        }
        const validCandidates: ValidCandidate[] = []
        const validEmptyDirCandidates: ValidEmptyDirCandidate[] = []

        for (let i = 0; i < resolvedEntries.length; i++) {
          throwIfAborted(ctx.signal)
          const entry = resolvedEntries[i]
          const canonicalPath = canonicalPaths[i]
          try {
            const stat = fs.lstatSync(entry.safePath)
            if (stat.isDirectory() && !stat.isSymbolicLink()) {
              workspaceManager.resolveSafePath(ctx, canonicalPath)
              const invalidReason = validateEmptyDirectoryTarget(ctx, entry.safePath, canonicalPath, stat)
              if (invalidReason) {
                recordReceipt(i, {
                  path: entry.requestPath,
                  success: false,
                  error: invalidReason,
                  fileMutationApplied: false,
                })
                continue
              }
              validEmptyDirCandidates.push({
                index: i,
                requestPath: entry.requestPath,
                safePath: entry.safePath,
                canonicalPath,
                stat,
              })
              continue
            }
            if (!stat.isFile() || stat.isSymbolicLink()) {
              recordReceipt(i, {
                path: entry.requestPath,
                success: false,
                error: 'delete_file 仅支持普通文件或空目录，不支持符号链接',
                fileMutationApplied: false,
              })
              continue
            }
            workspaceManager.resolveSafePath(ctx, canonicalPath)
            const snapshot = await readOldSnapshot(canonicalPath)
            validCandidates.push({
              index: i,
              requestPath: entry.requestPath,
              safePath: entry.safePath,
              canonicalPath,
              snapshot,
            })
          } catch (itemErr) {
            recordReceipt(i, {
              path: entry.requestPath,
              success: false,
              error: itemErr instanceof Error ? itemErr.message : 'Unknown error',
              fileMutationApplied: false,
            })
          }
        }

        const changes: Array<NonNullable<ToolResult['change']>> = []
        let changeRecordingFailed = false

        if (validCandidates.length > 0) {
          let trashResults: Array<{ path: string; ok: boolean; error?: string }>
          try {
            trashResults = await moveManyToSystemTrash(
              validCandidates.map(candidate => candidate.canonicalPath),
              { signal: ctx.signal },
            )
          } catch (batchErr) {
            const message = batchErr instanceof Error ? batchErr.message : 'Unknown error'
            // A timeout or process failure may happen mid-batch; inspect disk state so
            // already-trashed files still receive change records and rollback entries.
            trashResults = validCandidates.map(candidate => (
              fs.existsSync(candidate.canonicalPath)
                ? { path: candidate.canonicalPath, ok: false, error: message }
                : { path: candidate.canonicalPath, ok: true }
            ))
          }

          for (let j = 0; j < validCandidates.length; j++) {
            const candidate = validCandidates[j]
            const outcome = trashResults[j]
            if (!outcome?.ok) {
              recordReceipt(candidate.index, {
                path: candidate.requestPath,
                success: false,
                error: outcome?.error || 'Failed to move to trash',
                fileMutationApplied: !fs.existsSync(candidate.canonicalPath),
              })
              continue
            }
            try {
              const change = await commitDeleteChange(ctx, candidate.requestPath, candidate.canonicalPath, candidate.snapshot)
              if (change) changes.push(change)
              recordReceipt(candidate.index, {
                path: candidate.requestPath,
                success: true,
                output: `Moved to trash: ${candidate.requestPath}`,
                fileMutationApplied: true,
                ...(change && typeof change.id === 'string' ? { changeId: change.id } : {}),
              })
            } catch (recordErr) {
              if (recordErr instanceof ChangeRecordingError) changeRecordingFailed = true
              recordReceipt(candidate.index, {
                path: candidate.requestPath,
                success: false,
                error: recordErr instanceof Error ? recordErr.message : 'Unknown error',
                fileMutationApplied: true,
              })
            }
          }
        }

        // Remove empty directories deepest-first so nested empty dirs passed in any order succeed.
        if (validEmptyDirCandidates.length > 0) {
          const orderedDirs = [...validEmptyDirCandidates].sort(
            (a, b) => b.canonicalPath.length - a.canonicalPath.length || b.canonicalPath.localeCompare(a.canonicalPath),
          )
          for (const dirCandidate of orderedDirs) {
            throwIfAborted(ctx.signal)
            try {
              const change = await removeEmptyDirectoryAndRecord(
                ctx,
                dirCandidate.requestPath,
                dirCandidate.canonicalPath,
                dirCandidate.stat,
              )
              if (change) changes.push(change)
              recordReceipt(dirCandidate.index, {
                path: dirCandidate.requestPath,
                success: true,
                output: `Removed empty directory: ${dirCandidate.requestPath}`,
                fileMutationApplied: true,
                ...(change && typeof change.id === 'string' ? { changeId: change.id } : {}),
              })
            } catch (dirErr) {
              const isRecordingFailure = dirErr instanceof ChangeRecordingError
              if (isRecordingFailure) changeRecordingFailed = true
              recordReceipt(dirCandidate.index, {
                path: dirCandidate.requestPath,
                success: false,
                error: isRecordingFailure ? dirErr.message : formatRemoveEmptyDirError(dirErr),
                fileMutationApplied: isRecordingFailure,
              })
            }
          }
        }

        const succeededCount = receipts.filter(item => item.success).length
        const failedCount = receipts.length - succeededCount
        const batchStatus = failedCount === 0
          ? 'all_succeeded'
          : succeededCount === 0
            ? 'all_failed'
            : 'partial_success'
        const payload = {
          batch: true,
          batchStatus,
          succeededCount,
          failedCount,
          files: receipts,
        }
        return {
          success: failedCount === 0,
          output: JSON.stringify(payload),
          ...(changes.length > 0 ? { changes } : {}),
          metadata: {
            batch: true,
            batchStatus,
            succeededCount,
            failedCount,
            files: receipts,
            ...(changeRecordingFailed ? { fileMutationApplied: true, rollbackAvailable: false } : {}),
          },
        }
      })
    } catch (err) {
      return {
        success: false, output: err instanceof Error ? err.message : 'Unknown error',
        ...(err instanceof ChangeRecordingError ? { metadata: { fileMutationApplied: true, rollbackAvailable: false } } : {}),
      }
    }
  },
}

// ── create_dir ────────────────────────────────────────────────────────────

export const createDirTool: Tool = {
  name: 'create_dir',
  displayName: '创建目录',
  description: '创建目录',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
    },
    required: ['path'],
  },
  async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
    const { path: dirPath } = rawArgs as { path: string }
    try {
      const safePath = workspaceManager.resolveSafePath(ctx, dirPath)
      return await withFileLocks([safePath], async ([canonicalPath]) => {
        throwIfAborted(ctx.signal)
        workspaceManager.resolveSafePath(ctx, canonicalPath)
        const absent = missingParentDirectories(path.join(canonicalPath, '.directory-creation-probe'))
        fs.mkdirSync(canonicalPath, { recursive: true })
        const created = captureCreatedDirectories(path.join(canonicalPath, '.directory-creation-probe'), absent)
        const changes = await new ChangeStore().recordCreatedDirectories(ctx.tenantId, {
          sessionId: ctx.rootSessionId ?? ctx.sessionId, turnId: ctx.turnId ?? ctx.parentConversationId ?? ctx.conversationId,
          runId: ctx.rootRunId,
        }, created)
        return { success: true, output: `Created directory: ${dirPath}`, metadata: { createdDirectoryChangeIds: changes.map(change => change.id) } }
      })
    } catch (err) {
      return { success: false, output: err instanceof Error ? err.message : 'Unknown error' }
    }
  },
}
