import fs from 'node:fs'
import path from 'node:path'
import type { AgentContext, JSONSchema, Tool, ToolResult } from '../../core/agent-context/index.js'
import { workspaceManager } from '../../workspace/index.js'
import { canonicalFilePathSync, readFileVersionSync, withFileLocks, type FileVersion } from '../../shared/file-version.js'
import { throwIfAborted } from '../../core/utils/abort.js'
import { getToolOutputLimit } from '../../core/agent-loop/tool-output-limit.js'
import { MAX_FILE_SIZE } from './constants.js'
import { ChangeRecordingError, commitWriteChangeWithReceipt, decodeEditableText, readOldSnapshot } from './change-recorder.js'
import { describeFileBytes, formatWriteReceipt } from './write-receipt.js'
import { fileBatchSchema, hasFileBatch } from './file-batch.js'
import { startFileBatchProgress } from './file-batch-progress.js'

interface TextEdit { oldText: string; newText: string }
interface EditFileArgs { path: string; expectedHash: string; edits: TextEdit[] }

interface NormalizedTextIndex {
  normalized: string
  starts: number[]
  ends: number[]
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

function buildNormalizedIndex(text: string): NormalizedTextIndex {
  let normalized = ''
  const starts: number[] = []
  const ends: number[] = []
  for (let i = 0; i < text.length;) {
    if (text[i] === '\r' && text[i + 1] === '\n') {
      normalized += '\n'
      starts.push(i)
      ends.push(i + 2)
      i += 2
    } else {
      normalized += text[i] === '\r' ? '\n' : text[i]
      starts.push(i)
      ends.push(i + 1)
      i += 1
    }
  }
  return { normalized, starts, ends }
}

function detectPreferredLineEnding(text: string): '\r\n' | '\n' | null {
  let crlf = 0
  let lf = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\r' && text[i + 1] === '\n') {
      crlf++
      i++
    } else if (text[i] === '\n') {
      lf++
    }
  }
  if (crlf === 0 && lf === 0) return null
  if (crlf > 0 && lf === 0) return '\r\n'
  if (lf > 0 && crlf === 0) return '\n'
  return crlf >= lf ? '\r\n' : '\n'
}

function applyLineEndingStyle(text: string, lineEnding: '\r\n' | '\n' | null): string {
  if (!lineEnding || !/[\r\n]/.test(text)) return text
  const normalized = normalizeLineEndings(text)
  return lineEnding === '\r\n' ? normalized.replace(/\n/g, '\r\n') : normalized
}

function failure(code: string, message: string, metadata: Record<string, unknown> = {}): ToolResult {
  return { success: false, output: `${code}: ${message}`, error: code,
    metadata: { code, fileMutationApplied: false, ...metadata } }
}

interface NoMatchDiagnostics {
  firstLine: string
  candidateLines: number[]
  whitespaceOnlyDifference: boolean
  lineEndingNormalizedMatch: boolean
}

/** 1-based line number of a character offset in the original text. */
function lineNumberAt(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset; i++) {
    if (text[i] === '\n' || (text[i] === '\r' && text[i + 1] !== '\n')) line++
  }
  return line
}

function collectLineNumbers(haystack: string, needle: string, max = 5): number[] {
  if (!needle) return []
  const lines: number[] = []
  for (let at = haystack.indexOf(needle); at >= 0 && lines.length < max; at = haystack.indexOf(needle, at + 1)) {
    lines.push(lineNumberAt(haystack, at))
  }
  return lines
}

const collapseHorizontalWhitespace = (text: string) =>
  normalizeLineEndings(text).replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n')

/** Lightweight evidence so a model can correct a failed oldText in one retry instead of re-reading everything. */
function diagnoseNoMatch(original: string, oldText: string): { diagnostics: NoMatchDiagnostics; summary: string } {
  const firstLineRaw = oldText.split(/\r\n|\r|\n/).find(line => line.trim().length > 0) ?? ''
  const firstLine = firstLineRaw.trim().slice(0, 120)
  const exactLines = collectLineNumbers(original, firstLineRaw)
  const trimmedLines = exactLines.length ? exactLines : collectLineNumbers(original, firstLine)
  const whitespaceOnlyDifference = Boolean(firstLine) && collapseHorizontalWhitespace(original).includes(collapseHorizontalWhitespace(oldText))
  const lineEndingNormalizedMatch = /[\r\n]/.test(oldText) && normalizeLineEndings(original).includes(normalizeLineEndings(oldText))
  const diagnostics: NoMatchDiagnostics = {
    firstLine,
    candidateLines: (trimmedLines.length ? trimmedLines : exactLines).slice(0, 5),
    whitespaceOnlyDifference,
    lineEndingNormalizedMatch,
  }
  const hints: string[] = []
  if (diagnostics.candidateLines.length) {
    hints.push(`first non-empty line"${firstLine}" occurs at line(s) ${diagnostics.candidateLines.join(', ')}; check the surrounding lines included in oldText`)
  } else if (firstLine) {
    hints.push(`first non-empty line "${firstLine}" does not occur in the original file`)
  }
  if (whitespaceOnlyDifference) hints.push('content matches only after whitespace/indentation normalization; check spaces, tabs or blank lines')
  else if (lineEndingNormalizedMatch) hints.push('content differs only in line endings (CRLF/LF)')
  return { diagnostics, summary: hints.length ? ` (${hints.join('; ')})` : '' }
}

const EDIT_ITEM_KEYS = ['path', 'expectedHash', 'edits'] as const
const EDIT_ENTRY_KEYS = ['oldText', 'newText'] as const
const SHA256_HASH_PATTERN = /^sha256:[a-f0-9]{64}$/

function describeHashProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) {
    return 'expectedHash is required (sha256:<64 hex chars> from the latest receipt)'
  }
  if (value === 'missing') {
    return 'expectedHash "missing" is invalid for edit_file; use write_file to create a file'
  }
  if (!value.startsWith('sha256:')) {
    return 'expectedHash must start with "sha256:" followed by 64 lowercase hex chars'
  }
  const digest = value.slice('sha256:'.length)
  if (!/^[a-f0-9]+$/.test(digest)) {
    return /^[a-fA-F0-9]+$/.test(digest)
      ? 'expectedHash must use lowercase hex chars after "sha256:"'
      : 'expectedHash must contain only lowercase hex chars after "sha256:"'
  }
  if (digest.length !== 64) {
    return `expectedHash must have 64 hex chars after "sha256:" (got ${digest.length}); copy it from the latest receipt`
  }
  return SHA256_HASH_PATTERN.test(value) ? undefined : 'expectedHash must be sha256:<64 lowercase hex chars>'
}

function editItemProblem(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return 'arguments must be an object with {path, expectedHash, edits}'
  }
  const item = value as Record<string, unknown>
  if (Object.hasOwn(item, 'files')) {
    return 'nested "files" batch is not allowed'
  }
  const extraKey = Object.keys(item).find(key => !(EDIT_ITEM_KEYS as readonly string[]).includes(key))
  if (extraKey !== undefined) return `unsupported argument "${extraKey}"`
  if (typeof item.path !== 'string' || !item.path.trim()) {
    return 'path must be a non-empty string'
  }
  const hashProblem = describeHashProblem(item.expectedHash)
  if (hashProblem !== undefined) return hashProblem
  if (!Array.isArray(item.edits) || item.edits.length === 0) {
    return 'edits must be a non-empty array of {oldText, newText}'
  }
  for (const [index, edit] of item.edits.entries()) {
    if (!edit || typeof edit !== 'object' || Array.isArray(edit)) {
      return `edits[${index}] must be an object with {oldText, newText}`
    }
    const entry = edit as Record<string, unknown>
    const extraEditKey = Object.keys(entry).find(key => !(EDIT_ENTRY_KEYS as readonly string[]).includes(key))
    if (extraEditKey !== undefined) return `edits[${index}] has unsupported argument "${extraEditKey}"`
    if (typeof entry.oldText !== 'string' || entry.oldText.length === 0) {
      return `edits[${index}].oldText must be a non-empty string`
    }
    if (typeof entry.newText !== 'string') {
      return `edits[${index}].newText must be a string`
    }
  }
  return undefined
}

interface PreparedEdit {
  before: FileVersion & { content: Buffer }
  original: string
  afterBytes: Buffer
  replacements: number
}

function prepareEdit(canonicalPath: string, args: EditFileArgs, stat: fs.Stats): PreparedEdit | ToolResult {
  if (!stat.isFile()) return failure('EDIT_NOT_TEXT', 'Exact editing requires a regular text file, not a directory or device.')
  if (stat.size > MAX_FILE_SIZE) return failure('EDIT_FILE_TOO_LARGE', `File too large: exact editing supports files up to ${MAX_FILE_SIZE} bytes to keep memory bounded.`)
  const { content, hash } = readFileVersionSync(canonicalPath)
  if (!content) return missingFile()
  if (content.byteLength > MAX_FILE_SIZE) return failure('EDIT_FILE_TOO_LARGE', `File too large: exact editing supports files up to ${MAX_FILE_SIZE} bytes to keep memory bounded.`)
  if (hash !== args.expectedHash) return failure('EDIT_VERSION_CONFLICT', 'File changed after it was read. Read it again before editing.', {
    expectedHash: args.expectedHash, actualHash: hash,
  })
  const original = decodeEditableText(canonicalPath, content)
  if (original === null) return failure('EDIT_NOT_TEXT', 'The file must be valid UTF-8 text, without binary content.')

  const matches: Array<{ start: number; end: number; newText: string; index: number }> = []
  let normalizedIndex: NormalizedTextIndex | null = null
  for (const [index, edit] of args.edits.entries()) {
    const start = original.indexOf(edit.oldText)
    if (start >= 0) {
      // Search from the next character, not the end, so overlapping duplicate matches are ambiguous too.
      if (original.indexOf(edit.oldText, start + 1) >= 0) return failure('EDIT_AMBIGUOUS_MATCH', `edits[${index}].oldText occurs more than once; supply a larger unique context.`, { editIndex: index })
      matches.push({ start, end: start + edit.oldText.length, newText: edit.newText, index })
      continue
    }
    // Models reading LF-normalized display can still edit CRLF/mixed files safely.
    if (/[\r\n]/.test(edit.oldText)) {
      normalizedIndex ??= buildNormalizedIndex(original)
      const normOldText = normalizeLineEndings(edit.oldText)
      const normStart = normalizedIndex.normalized.indexOf(normOldText)
      if (normStart >= 0) {
        if (normalizedIndex.normalized.indexOf(normOldText, normStart + 1) >= 0) {
          return failure(
            'EDIT_AMBIGUOUS_MATCH',
            `edits[${index}].oldText only matches when line endings (CRLF/LF) are normalized, and occurs more than once; supply a larger unique context or exact line endings.`,
            { editIndex: index, lineEndingMismatch: true },
          )
        }
        const origStart = normalizedIndex.starts[normStart]
        const origEnd = normalizedIndex.ends[normStart + normOldText.length - 1]
        const matchedOriginal = original.slice(origStart, origEnd)
        const adaptedNewText = applyLineEndingStyle(edit.newText, detectPreferredLineEnding(matchedOriginal))
        matches.push({ start: origStart, end: origEnd, newText: adaptedNewText, index })
        continue
      }
    }
    const { diagnostics, summary } = diagnoseNoMatch(original, edit.oldText)
    return failure('EDIT_NO_MATCH', `edits[${index}].oldText does not occur in the original file.${summary}`, {
      editIndex: index, diagnostics,
    })
  }
  matches.sort((a, b) => a.start - b.start)
  for (let index = 1; index < matches.length; index++) {
    if (matches[index].start < matches[index - 1].end) return failure('EDIT_OVERLAPPING_MATCHES', 'Two edits refer to overlapping original text; combine them into one replacement.', {
      editIndices: [matches[index - 1].index, matches[index].index],
    })
  }
  let updated = original
  for (const match of [...matches].reverse()) updated = updated.slice(0, match.start) + match.newText + updated.slice(match.end)
  const afterBytes = Buffer.from(updated, 'utf8')
  if (afterBytes.toString('utf8') !== updated || afterBytes.includes(0)) return failure('EDIT_NOT_TEXT', 'Replacement must remain valid UTF-8 text without binary content.')
  return { before: { content, hash }, original, afterBytes, replacements: matches.length }
}

function missingFile(): ToolResult {
  return failure('EDIT_FILE_MISSING', 'The file does not exist; use write_file to create it.')
}

function editError(error: unknown): ToolResult {
  if (error instanceof ChangeRecordingError) return failure('EDIT_RECORD_FAILED', error.message + (error.receipt ? '\n' + formatWriteReceipt(error.receipt) : ''), { ...error.receipt, actualHash: error.receipt?.expectedHash, fileMutationApplied: true, rollbackAvailable: false })
  return failure('EDIT_FAILED', error instanceof Error ? error.message : String(error))
}

/** The caller holds the canonical path lock through snapshot, write and recording. */
async function executeEdit(canonicalPath: string, args: EditFileArgs, ctx: AgentContext): Promise<ToolResult> {
  try {
    throwIfAborted(ctx.signal)
    workspaceManager.resolveSafePath(ctx, canonicalPath)
    let stat: fs.Stats
    try { stat = fs.statSync(canonicalPath) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return missingFile()
      throw error
    }
    const prepared = prepareEdit(canonicalPath, args, stat)
    if ('success' in prepared) return prepared
    const { before, original, afterBytes, replacements } = prepared
    if (before.content.equals(afterBytes)) {
      const receipt = describeFileBytes(canonicalPath, before, original)
      return { success: true, output: `No change: ${canonicalPath}\n${formatWriteReceipt(receipt)}`,
        metadata: { ...receipt, noChange: true, oldHash: before.hash, newHash: before.hash, fileMutationApplied: false } }
    }

    throwIfAborted(ctx.signal)
    // Keep a durable byte snapshot for large files before mutating them.
    const snapshot = await readOldSnapshot(canonicalPath)
    if (snapshot.oldHash !== before.hash || !snapshot.exists) {
      return failure('EDIT_VERSION_CONFLICT', 'File changed while preparing its rollback snapshot. Read it again before editing.', {
        expectedHash: args.expectedHash, actualHash: snapshot.oldHash,
      })
    }
    try { fs.writeFileSync(canonicalPath, afterBytes) }
    catch (error) {
      const actual = readFileVersionSync(canonicalPath)
      if (actual.hash !== before.hash) {
        const { change, receipt } = await commitWriteChangeWithReceipt(ctx, args.path, canonicalPath, snapshot)
        return { success: false, error: 'EDIT_WRITE_FAILED', output: `Write failed after changing the file; its actual bytes were recorded: ${error instanceof Error ? error.message : String(error)}\n${formatWriteReceipt(receipt)}`,
          change, metadata: { ...receipt, code: 'EDIT_WRITE_FAILED', fileMutationApplied: true, rollbackAvailable: !change.truncated } }
      }
      throw error
    }
    const { change, receipt } = await commitWriteChangeWithReceipt(ctx, args.path, canonicalPath, snapshot)
    return { success: true, output: `Edited ${canonicalPath}: ${replacements} replacement(s)\n${formatWriteReceipt(receipt)}`,
      change, metadata: { ...receipt, oldHash: before.hash, newHash: change.newHash, replacements, fileMutationApplied: true, rollbackAvailable: !change.truncated } }
  } catch (error) { return editError(error) }
}

const pathKey = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
const fileIdentity = (file: string, stat: fs.Stats) => stat.ino ? `${stat.dev}:${stat.ino}` : pathKey(file)
const duplicateTarget = () => failure('FILE_BATCH_TARGET_CONFLICT', 'Batch targets must be distinct files without aliases or ancestor/descendant conflicts.')
const notExecuted = () => failure('EDIT_BATCH_NOT_EXECUTED', 'Not executed because another item failed batch preflight.')

function batchStat(file: string): fs.Stats | ToolResult {
  try { return fs.statSync(file) }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? missingFile() : editError(error) }
}

function batchRow(requestedHash: string | null, file: string, result: ToolResult) {
  const details = result.metadata
  // An input version is not an observed version. Missing or unobserved bytes
  // must not be presented as a new hash that the caller can use for a retry.
  const observed = result.success ? details?.expectedHash : details?.actualHash ?? result.change?.newHash
  const expectedHash = typeof observed === 'string' ? observed : null
  let message = result.success ? '' : result.output.slice(0, 160)
  while (JSON.stringify(message).length > 162) message = message.slice(0, -1)
  return { path: file, success: result.success, error: result.error ?? null,
    output: { expectedHash, sha256: expectedHash?.startsWith('sha256:') ? expectedHash.slice(7) : null,
      requestedHash, fileMutationApplied: details?.fileMutationApplied === true,
      ...(message ? { message } : {}) } }
}

type BatchRow = ReturnType<typeof batchRow>
function batchEnvelope(files: BatchRow[], preflightFailed: boolean) {
  const succeededCount = files.filter(file => file.success).length
  return { batch: true, batchStatus: succeededCount === files.length ? 'all_succeeded' : succeededCount ? 'partial_success' : 'all_failed',
    succeededCount, failedCount: files.length - succeededCount, preflightFailed, files }
}

async function executeBatch(raw: Record<string, unknown>, ctx: AgentContext): Promise<ToolResult> {
  const batchFailure = (code: string, message: string, extra: Record<string, unknown> = {}) =>
    failure(code, message, { batch: true, preflightFailed: true, ...extra })
  const extraTopKey = Object.keys(raw).find(key => key !== 'files')
  if (extraTopKey !== undefined) {
    return batchFailure('EDIT_INVALID_ARGUMENTS', `Cannot mix top-level "${extraTopKey}" with "files"; use only files:[{path, expectedHash, edits}].`)
  }
  const files = raw.files
  if (!Array.isArray(files) || files.length < 1 || files.length > 16) {
    return batchFailure('EDIT_INVALID_ARGUMENTS', `files must be an array with 1 to 16 items (got ${Array.isArray(files) ? files.length : typeof files}).`)
  }
  for (const [index, item] of files.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return batchFailure('EDIT_INVALID_ARGUMENTS', `files[${index}] must be an object with {path, expectedHash, edits}.`)
    }
    if (Object.hasOwn(item, 'files')) {
      return batchFailure('EDIT_INVALID_ARGUMENTS', `files[${index}] cannot nest "files"; pass flat single-file items.`)
    }
  }
  const rawItems = files as Record<string, unknown>[]
  const targets = rawItems.map((item, index) => {
    const rawPath = typeof item.path === 'string' ? item.path : ''
    const hasPath = rawPath.trim().length > 0
    const requestedHash = typeof item.expectedHash === 'string' ? item.expectedHash : null
    const problem = editItemProblem(item)
    return {
      index,
      rawPath,
      hasPath,
      requestedHash,
      args: problem === undefined ? (item as unknown as EditFileArgs) : undefined,
      file: rawPath,
      itemReason: problem,
      itemProblem: problem === undefined ? undefined : failure('EDIT_INVALID_ARGUMENTS', `files[${index}]: ${problem}`, { index }),
      structuralProblem: undefined as ToolResult | undefined,
    }
  })
  if (targets.every(target => target.itemProblem !== undefined)) {
    const invalidItems = targets.map(target => ({ index: target.index, path: target.rawPath, reason: target.itemReason! }))
    const detail = invalidItems.map(entry => `files[${entry.index}]: ${entry.reason}`).join('; ')
    const limit = Math.max(120, getToolOutputLimit(ctx.toolProfile, ctx) - 'EDIT_INVALID_ARGUMENTS: '.length)
    const bounded = detail.length > limit ? `${detail.slice(0, Math.max(1, limit - 1))}…` : detail
    return batchFailure('EDIT_INVALID_ARGUMENTS', bounded, {
      invalidItems,
      batchStatus: 'all_failed',
      succeededCount: 0,
      failedCount: targets.length,
    })
  }
  const finish = (results: ToolResult[], preflightFailed: boolean): ToolResult => {
    const envelope = batchEnvelope(targets.map(({ requestedHash, file }, index) => batchRow(requestedHash, file, results[index])), preflightFailed)
    const changes = results.flatMap(result => result.change ? [result.change] : [])
    const success = envelope.failedCount === 0
    return { success, ...(!success ? { error: preflightFailed ? 'EDIT_BATCH_PREFLIGHT_FAILED' : 'EDIT_BATCH_FAILED' } : {}),
      output: JSON.stringify(envelope), ...(changes.length ? { changes } : {}),
      metadata: { ...envelope, fileMutationApplied: results.some(result => result.metadata?.fileMutationApplied === true) } }
  }
  const abortPreflight = () => finish(targets.map(({ structuralProblem }) => structuralProblem ?? notExecuted()), true)
  for (const target of targets) {
    if (!target.hasPath) continue
    try {
      throwIfAborted(ctx.signal)
      target.file = canonicalFilePathSync(workspaceManager.resolveSafePath(ctx, target.rawPath))
      workspaceManager.resolveSafePath(ctx, target.file)
    } catch (error) { target.structuralProblem = editError(error) }
  }
  // Ensure the structured receipts fit before any write; errors are bounded and
  // full file previews are omitted so each measured version stays visible.
  const largestRows = targets.map(({ requestedHash, file }) => batchRow(requestedHash, file, failure('E'.repeat(64), 'x'.repeat(160), {
    actualHash: 'sha256:' + 'f'.repeat(64),
  })))
  if (JSON.stringify(batchEnvelope(largestRows, false)).length + 24 > getToolOutputLimit(ctx.toolProfile, ctx)) {
    return batchFailure('FILE_BATCH_OUTPUT_BUDGET', 'Batch receipts exceed the output budget. Split the batch; no files were modified.')
  }
  if (targets.some(target => target.structuralProblem)) return abortPreflight()
  const pathTargets = targets.filter(target => target.hasPath)
  try {
    return await withFileLocks(pathTargets.map(target => target.file), async canonicalPaths => {
      const canonicalByIndex = new Map<number, string>()
      const identityByIndex = new Map<number, string | null>()
      const structuralStats: Array<{ structural: ToolResult } | { stat: fs.Stats | ToolResult }> = pathTargets.map((target, lockIndex) => {
        try {
          throwIfAborted(ctx.signal)
          const file = canonicalPaths[lockIndex]
          canonicalByIndex.set(target.index, file)
          if (pathKey(canonicalFilePathSync(workspaceManager.resolveSafePath(ctx, target.rawPath))) !== pathKey(file)
            || pathKey(target.file) !== pathKey(file)) {
            return { structural: failure('FILE_BATCH_PATH_CHANGED', 'The target changed while waiting for batch locks.') }
          }
          workspaceManager.resolveSafePath(ctx, file)
          const stat = batchStat(file)
          return { stat }
        } catch (error) { return { structural: editError(error) } }
      })
      const paths = canonicalPaths.map(pathKey)
      const identities = structuralStats.map((entry, lockIndex) => {
        const id = 'stat' in entry && !('success' in entry.stat) ? fileIdentity(canonicalPaths[lockIndex], entry.stat) : null
        identityByIndex.set(pathTargets[lockIndex].index, id)
        return id
      })
      // Structural/security preflight (workspace escape, path change, duplicate/alias/hard-link targets)
      // still aborts the whole batch before any file is mutated. Per-file argument, version, and match
      // failures are isolated to their own file so valid independent siblings still succeed.
      for (const [lockIndex, target] of pathTargets.entries()) {
        const entry = structuralStats[lockIndex]
        if ('structural' in entry) {
          target.structuralProblem = entry.structural
        } else if (paths.some((other, j) => j !== lockIndex && (paths[lockIndex] === other || paths[lockIndex].startsWith(other + path.sep)
          || other.startsWith(paths[lockIndex] + path.sep) || (identities[lockIndex] !== null && identities[lockIndex] === identities[j])))) {
          target.structuralProblem = duplicateTarget()
        }
      }
      if (targets.some(target => target.structuralProblem)) return abortPreflight()
      const results: ToolResult[] = []
      const itemProcessed = startFileBatchProgress(ctx, targets.length)
      const record = (result: ToolResult) => { results.push(result); itemProcessed(result) }
      for (const target of targets) {
        if (target.itemProblem) {
          record(target.itemProblem)
          continue
        }
        const file = canonicalByIndex.get(target.index)!
        const expectedPathKey = pathKey(file)
        const expectedIdentity = identityByIndex.get(target.index) ?? null
        try {
          throwIfAborted(ctx.signal)
          if (pathKey(canonicalFilePathSync(workspaceManager.resolveSafePath(ctx, target.rawPath))) !== expectedPathKey) {
            record(failure('FILE_BATCH_PATH_CHANGED', 'The target changed after batch preflight.'))
            continue
          }
          const stat = batchStat(file)
          record('success' in stat ? stat : (expectedIdentity !== null && fileIdentity(file, stat) !== expectedIdentity)
            ? failure('FILE_BATCH_PATH_CHANGED', 'The file identity changed after batch preflight.')
            : await executeEdit(file, target.args!, ctx))
        } catch (error) { record(editError(error)) }
      }
      return finish(results, false)
    })
  } catch (error) {
    return batchFailure('EDIT_BATCH_PREFLIGHT_FAILED', editError(error).output)
  }
}

const singleSchema: JSONSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    path: { type: 'string', minLength: 1, description: '目标文件路径，使用同一文件最近一次 read_file / write_file / edit_file 返回的 path。' },
    expectedHash: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$', description: '同一文件最近一次 read_file / write_file / edit_file 成功返回的完整文件字节 SHA-256 版本；不是片段 hash，不要自行猜测。' },
    edits: { type: 'array', minItems: 1, description: '在同一原文件上同时定位；不使用前一个替换产生的内容定位后一个。', items: {
      type: 'object', additionalProperties: false,
      properties: {
        oldText: { type: 'string', minLength: 1, description: '无行号的精确原文。必须在原文件中仅出现一次，换行和空白也必须相同。' },
        newText: { type: 'string', description: '替换后的原文，可为空以删除该片段；需要保留的 CRLF/BOM 请原样保留。' },
      }, required: ['oldText', 'newText'],
    } },
  }, required: ['path', 'expectedHash', 'edits'],
}

export const editFileTool: Tool = {
  name: 'edit_file', displayName: '精确编辑文件',
  description: '对已有 UTF-8 文本文件做精确替换（保留 CRLF/BOM）。传入最新回执 expectedHash；每项 edits.oldText 须非空、唯一且不重叠；支持批量 files（1–16 项）。',
  parameters: { ...fileBatchSchema(singleSchema), additionalProperties: false },
  async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
    if (hasFileBatch(rawArgs)) return executeBatch(rawArgs as Record<string, unknown>, ctx)
    const problem = editItemProblem(rawArgs)
    if (problem !== undefined) return failure('EDIT_INVALID_ARGUMENTS', problem)
    const args = rawArgs as EditFileArgs
    try {
      const target = workspaceManager.resolveSafePath(ctx, args.path)
      return await withFileLocks([target], async ([canonicalPath]) => executeEdit(canonicalPath, args, ctx))
    } catch (error) { return editError(error) }
  },
}
