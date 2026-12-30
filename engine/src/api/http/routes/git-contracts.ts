import { isUtf8 } from 'node:buffer'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { resolveGitMetadataPath, resolveGitPath, type GitWorkspace } from './git-workspace.js'

export type GitRun = (workspace: GitWorkspace, args: string[]) => Promise<string>
interface DiffLine { type: 'add' | 'delete' | 'context'; oldLineNumber: number | null; newLineNumber: number | null; content: string }
interface Hunk { id: string; oldStart: number; oldLines: number; newStart: number; newLines: number; heading?: string; lines: DiffLine[] }
export interface ParsedPatch { header: string[]; hunks: Array<{ hunk: Hunk; raw: string[] }> }
const HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

/** Keep the exact patch bytes alongside render data. An ordinal alone can
 * silently refer to a different edit after a file changes. */
export function parsePatch(raw: string): ParsedPatch {
  const parsed: ParsedPatch = { header: [], hunks: [] }
  let current: ParsedPatch['hunks'][number] | undefined
  let oldLine = 0, newLine = 0
  for (const line of raw.split('\n')) {
    const match = HEADER.exec(line)
    if (match) {
      oldLine = Number(match[1]); newLine = Number(match[3])
      current = { raw: [line], hunk: { id: '', oldStart: oldLine, oldLines: match[2] === undefined ? 1 : Number(match[2]), newStart: newLine, newLines: match[4] === undefined ? 1 : Number(match[4]), heading: match[5].trim() || undefined, lines: [] } }
      parsed.hunks.push(current)
    } else if (!current) {
      if (line) parsed.header.push(line)
    } else if (/^[ +\\-]/.test(line)) {
      current.raw.push(line)
      const content = line.slice(1)
      if (line[0] === '+') current.hunk.lines.push({ type: 'add', oldLineNumber: null, newLineNumber: newLine++, content })
      else if (line[0] === '-') current.hunk.lines.push({ type: 'delete', oldLineNumber: oldLine++, newLineNumber: null, content })
      else if (line[0] === ' ') current.hunk.lines.push({ type: 'context', oldLineNumber: oldLine++, newLineNumber: newLine++, content })
    }
  }
  parsed.hunks.forEach((item, index) => {
    item.hunk.id = `h${index}-${createHash('sha256').update([...parsed.header, ...item.raw].join('\n')).digest('hex').slice(0, 24)}`
  })
  return parsed
}
function missingObject(error: unknown): boolean {
  const value = error as { stderr?: string }
  return /does not exist in|exists on disk, but not in|path .* does not exist|not a valid object name|invalid object name 'HEAD'|unknown revision|bad revision 'HEAD'|is in the index, but not at stage [123]/i.test(value.stderr ?? '')
}
function isUnmergedStageZeroError(error: unknown): boolean {
  const value = error as { stderr?: string }
  return /is in the index, but not at stage 0/i.test(value.stderr ?? '')
}
async function version(run: GitRun, workspace: GitWorkspace, spec: string): Promise<{ exists: boolean; content: string }> {
  try { return { exists: true, content: await run(workspace, ['show', spec]) } }
  catch (error) { if (missingObject(error)) return { exists: false, content: '' }; throw error }
}
type GitStream = (cwd: GitWorkspace, args: string[], consume: (chunk: Buffer) => void) => Promise<void>

// Never convert a blob to UTF-8 before deciding whether it is a text file.
async function readBlob(stream: GitStream, repo: GitWorkspace, spec: string): Promise<Buffer> {
  const chunks: Buffer[] = []
  await stream(repo, ['cat-file', 'blob', spec], chunk => { chunks.push(chunk) })
  return Buffer.concat(chunks)
}
function isBinary(bytes: Buffer): boolean {
  return bytes.includes(0) || !isUtf8(bytes) || bytes.subarray(0, 5).toString() === '%PDF-'
}
function snapshot(bytes: Buffer) {
  return { size: bytes.length, base64: bytes.toString('base64') }
}
export async function readCommitSnapshot(stream: GitStream, workspace: GitWorkspace, hash: string, file: string) {
  const scoped = await rootFile(workspace, file)
  const bytes = await readBlob(stream, scoped.repo, `${hash}:${scoped.file}`)
  return isBinary(bytes) ? { success: true, content: '', snapshot: snapshot(bytes) } : { success: true, content: bytes.toString() }
}
async function blobVersion(stream: GitStream, repo: GitWorkspace, spec: string): Promise<Buffer | null> {
  try { return await readBlob(stream, repo, spec) }
  catch (error) { if (missingObject(error)) return null; throw error }
}
async function readWorktreeFile(absolute: string): Promise<Buffer | null> {
  try {
    if ((await fs.stat(absolute)).size > 16 * 1024 * 1024) throw new Error('文件超过 Git 差异预览上限（16 MiB），请在文件中打开')
    return await fs.readFile(absolute)
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return null }
}
async function indexVersionOrFallback(
  stream: GitStream,
  workspace: GitWorkspace,
  file: string,
  fallback: () => Promise<Buffer | null>,
): Promise<Buffer | null> {
  try { return await blobVersion(stream, workspace, `:0:${file}`) }
  catch (error) { if (isUnmergedStageZeroError(error)) return fallback(); throw error }
}
async function rootFile(workspace: GitWorkspace, file: string): Promise<{ repo: GitWorkspace; file: string; absolute: string }> {
  if (!workspace.repository) throw new Error('The current workspace is not a Git repository')
  const absolute = await resolveGitPath(workspace, file)
  const repo = { ...workspace, cwd: workspace.repository.workTree }
  return { repo, file: path.relative(repo.cwd, absolute).replace(/\\/g, '/'), absolute }
}
export async function diffPatch(run: GitRun, workspace: GitWorkspace, file: string, staged: boolean, base?: string): Promise<{ parsed: ParsedPatch; raw: string; repo: GitWorkspace }> {
  const scoped = await rootFile(workspace, file)
  const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '--unified=3']
  if (staged) args.push('--cached')
  else if (base === 'head') args.push('HEAD')
  args.push('--', scoped.file)
  const raw = await run(scoped.repo, args)
  return { raw, parsed: parsePatch(raw), repo: scoped.repo }
}
export async function readDiff(run: GitRun, workspace: GitWorkspace, file: string, staged: boolean, base: string | undefined, includeContent: boolean, stream: GitStream) {
  const scoped = await rootFile(workspace, file)
  const patch = await diffPatch(run, workspace, file, staged, base)
  const old = includeContent
    ? staged || base === 'head'
      ? await blobVersion(stream, scoped.repo, `HEAD:${scoped.file}`)
      : await indexVersionOrFallback(stream, scoped.repo, scoped.file, async () => {
        const head = await blobVersion(stream, scoped.repo, `HEAD:${scoped.file}`)
        return head ?? blobVersion(stream, scoped.repo, `:2:${scoped.file}`)
      })
    : Buffer.alloc(0)
  const next = staged
    ? await indexVersionOrFallback(stream, scoped.repo, scoped.file, () => readWorktreeFile(scoped.absolute))
    : await readWorktreeFile(scoped.absolute)
  const binary = /^Binary files /m.test(patch.raw) || !!old && isBinary(old) || !!next && isBinary(next)
  const newContentHash = next && !binary ? `sha256:${createHash('sha256').update(next).digest('hex')}` : undefined
  return {
    success: true,
    diff: {
      path: file,
      changeType: !old ? 'added' : !next ? 'deleted' : 'modified',
      binary,
      oldContent: includeContent && !binary && old ? old.toString() : '',
      newContent: includeContent && !binary && next ? next.toString() : '',
      before: includeContent && binary && old ? snapshot(old) : undefined,
      after: includeContent && binary && next ? snapshot(next) : undefined,
      newContentHash,
      hunks: binary ? [] : patch.parsed.hunks.map(item => item.hunk),
    },
  }
}
/** Worktree edits reverse only on worktree; stage/unstage mutate only index.
 * An opaque ID has to match the current complete patch header and block. */
export async function selectedPatch(run: GitRun, workspace: GitWorkspace, file: string, id: string, staged: boolean): Promise<{ patch: string; repo: GitWorkspace }> {
  const result = await diffPatch(run, workspace, file, staged)
  const chosen = result.parsed.hunks.find(item => item.hunk.id === id)
  if (!chosen) throw new Error('变更块已变化或不支持部分操作，请刷新后重试。')
  return { patch: [...result.parsed.header, ...chosen.raw].join('\n') + '\n', repo: result.repo }
}
export async function mergeState(workspace: GitWorkspace): Promise<{ merging: boolean; mergeMessage?: string }> {
  if (!workspace.repository) return { merging: false }
  const resolve = (name: string) => resolveGitMetadataPath(workspace, name)
  try { await fs.readFile(await resolve('MERGE_HEAD'), 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { merging: false }; throw error }
  try {
    const content = await fs.readFile(await resolve('MERGE_MSG'), 'utf8')
    return { merging: true, mergeMessage: content.split('\n').filter(line => !line.startsWith('#')).join('\n').trim() || undefined }
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { merging: true }; throw error }
}
export function parseBlame(raw: string) {
  const lines: Array<{ hash: string; shortHash: string; author: string; date: string; subject: string; boundary?: boolean }> = []
  let row = 0, hash = '', author = '', date = '', subject = '', boundary = false
  for (const value of raw.split('\n')) {
    const line = value.replace(/\r$/, '')
    const match = /^([0-9a-f]{40,64}) \d+ (\d+)(?: \d+)?$/.exec(line)
    if (match) { hash = match[1]; row = Number(match[2]); author = ''; date = ''; subject = ''; boundary = false }
    else if (line.startsWith('\t')) lines[row - 1] = { hash, shortHash: hash.slice(0, 8), author, date, subject, ...(boundary ? { boundary: true } : {}) }
    else if (line === 'boundary') boundary = true
    else if (line.startsWith('author ')) author = line.slice(7)
    else if (line.startsWith('author-time ')) date = new Date(Number(line.slice(12)) * 1000).toISOString()
    else if (line.startsWith('summary ')) subject = line.slice(8)
  }
  return lines
}
export async function blame(run: GitRun, workspace: GitWorkspace, file: string) {
  const scoped = await rootFile(workspace, file)
  let head: string
  try { head = (await run(scoped.repo, ['rev-parse', '--verify', 'HEAD'])).trim() }
  catch (error) { if (/Needed a single revision|ambiguous argument 'HEAD'/.test((error as { stderr?: string }).stderr ?? '')) return { success: true, lines: [] }; throw error }
  const content = await version(run, scoped.repo, `HEAD:${scoped.file}`)
  if (!content.exists || content.content.includes('\0') || Buffer.byteLength(content.content) > 2 * 1024 * 1024) return { success: true, head, lines: [] }
  return { success: true, head, lines: parseBlame(await run(scoped.repo, ['blame', '--line-porcelain', 'HEAD', '--', scoped.file])) }
}
export async function userName(run: GitRun, workspace: GitWorkspace) {
  const read = async (key: string): Promise<string | undefined> => {
    try { return (await run(workspace, ['config', '--get', key])).trim() || undefined }
    catch (error) { if ((error as { code?: number }).code === 1) return undefined; throw error }
  }
  const [name, email] = await Promise.all([read('user.name'), read('user.email')])
  return { success: true, name, email }
}
export async function listAuthors(run: GitRun, workspace: GitWorkspace) {
  let raw: string
  try { raw = await run(workspace, ['log', 'HEAD', '--format=%an']) }
  catch (error) { if (/does not have any commits|ambiguous argument 'HEAD'|bad revision 'HEAD'/i.test((error as { stderr?: string }).stderr ?? '')) return { success: true, authors: [] }; throw error }
  const counts = new Map<string, number>()
  for (const line of raw.split('\n')) { const name = line.trim(); if (name) counts.set(name, (counts.get(name) ?? 0) + 1) }
  return { success: true, authors: [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name) }
}
interface ConflictSideAuthor { author: string; shortHash?: string; subject?: string; ref?: string }
function sanitizeConflictRef(raw?: string): string | undefined {
  const token = raw?.trim().split(/\s+/)[0] ?? ''
  if (!token || token.length > 256 || token.startsWith('-') || /[\u0000-\u001f\u007f:~^?*[\\]/.test(token) || token.includes('..') || token.includes('@{')) return undefined
  return token
}
async function readRefFileAuthor(run: GitRun, repo: GitWorkspace, ref: string, relFile: string): Promise<ConflictSideAuthor | undefined> {
  const parse = (raw: string): ConflictSideAuthor | undefined => {
    const line = raw.split(/\r?\n/).find(Boolean)
    if (!line) return undefined
    const [author, shortHash, subject] = line.split('\x1f')
    const trimmed = author?.trim()
    if (!trimmed) return undefined
    return { author: trimmed, shortHash: shortHash?.trim() || undefined, subject: subject?.trim() || undefined, ref }
  }
  try {
    const byFile = parse(await run(repo, ['log', '-1', '--format=%an%x1f%h%x1f%s', ref, '--', relFile]))
    if (byFile) return byFile
  } catch { /* ref may not exist or lack file path */ }
  try {
    return parse(await run(repo, ['log', '-1', '--format=%an%x1f%h%x1f%s', ref]))
  } catch {
    return undefined
  }
}
export async function conflictAuthors(run: GitRun, workspace: GitWorkspace, file: string, incomingRef?: string) {
  const scoped = await rootFile(workspace, file)
  const current = await readRefFileAuthor(run, scoped.repo, 'HEAD', scoped.file)
  const candidates = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REBASE_HEAD']
  const sanitized = sanitizeConflictRef(incomingRef)
  if (sanitized && !candidates.includes(sanitized) && sanitized !== 'HEAD') candidates.push(sanitized)
  let incoming: ConflictSideAuthor | undefined
  for (const ref of candidates) {
    incoming = await readRefFileAuthor(run, scoped.repo, ref, scoped.file)
    if (incoming) break
  }
  return { success: true, ...(current ? { current } : {}), ...(incoming ? { incoming } : {}) }
}

export interface GitBranchCompareFile {
  path: string
  oldPath?: string
  code: string
  additions: number
  deletions: number
  binary: boolean
}

export interface GitBranchCompareResult {
  success: boolean
  error?: string
  baseRef?: string
  headRef?: string
  mergeBase?: string
  commitCount?: number
  files?: GitBranchCompareFile[]
}

/**
 * Branch comparison (baseRef...HEAD): read-only query returning merge-base,
 * ahead commit count, and file diff summary relative to repository root.
 */
export async function compareBranch(
  run: GitRun,
  workspace: GitWorkspace,
  baseRef: string,
): Promise<GitBranchCompareResult> {
  if (!workspace.repository) throw new Error('The current workspace is not a Git repository')
  const ref = baseRef.trim()
  if (
    !ref ||
    ref.length > 512 ||
    ref.startsWith('-') ||
    ref.includes(':') ||
    ref.includes('..') ||
    ref.includes('@{') ||
    /[\u0000-\u001f\u007f\s]/.test(ref)
  ) {
    return { success: false, error: '基准分支名无效。' }
  }
  const repo = { ...workspace, cwd: workspace.repository.workTree }
  let baseCommit: string
  try {
    baseCommit = (await run(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim()
  } catch {
    return { success: false, error: `基准分支或提交不存在：${ref}` }
  }
  if (!/^[0-9a-f]{7,64}$/i.test(baseCommit)) {
    return { success: false, error: `基准分支或提交无效：${ref}` }
  }

  const headRef = (await run(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() || 'HEAD'
  let mergeBase = baseCommit
  try {
    const resolved = (await run(repo, ['merge-base', baseCommit, 'HEAD'])).trim()
    if (resolved) mergeBase = resolved
  } catch {
    // Disjoint histories (e.g. orphan branch): fall back to the resolved base commit hash.
  }

  let commitCount = 0
  try {
    const countRaw = (await run(repo, ['rev-list', '--count', `${mergeBase}..HEAD`])).trim()
    commitCount = Number.parseInt(countRaw, 10) || 0
  } catch {
    commitCount = 0
  }

  const [statusOut, numstatOut] = await Promise.all([
    run(repo, ['diff', '--name-status', '-M', '-z', mergeBase, 'HEAD']),
    run(repo, ['diff', '--numstat', '-M', '-z', mergeBase, 'HEAD']),
  ])

  const files: GitBranchCompareFile[] = []
  const byPath = new Map<string, GitBranchCompareFile>()
  const statusTokens = statusOut.split('\0')
  for (let i = 0; i < statusTokens.length; ) {
    const rawCode = statusTokens[i++]
    if (!rawCode) continue
    const code = rawCode.replace(/\d+$/, '').toUpperCase() || 'M'
    if (code === 'R' || code === 'C') {
      const oldPath = statusTokens[i++]
      const nextPath = statusTokens[i++]
      if (!nextPath) continue
      const entry: GitBranchCompareFile = {
        path: nextPath,
        oldPath: oldPath || undefined,
        code,
        additions: 0,
        deletions: 0,
        binary: false,
      }
      files.push(entry)
      byPath.set(nextPath, entry)
    } else {
      const nextPath = statusTokens[i++]
      if (!nextPath) continue
      const entry: GitBranchCompareFile = {
        path: nextPath,
        code,
        additions: 0,
        deletions: 0,
        binary: false,
      }
      files.push(entry)
      byPath.set(nextPath, entry)
    }
  }

  const numTokens = numstatOut.split('\0')
  for (let i = 0; i < numTokens.length; ) {
    const rec = numTokens[i++]
    if (!rec) continue
    const parts = rec.split('\t')
    if (parts.length < 3) continue
    const [addStr, delStr, maybePath] = parts
    let filePath = maybePath
    if (filePath === '') {
      // -z -M rename format: <add>\t<del>\t\0<oldPath>\0<newPath>\0
      i += 1
      filePath = numTokens[i++] ?? ''
    }
    const entry = byPath.get(filePath)
    if (!entry) continue
    if (addStr === '-' || delStr === '-') {
      entry.binary = true
    } else {
      entry.additions = Number.parseInt(addStr, 10) || 0
      entry.deletions = Number.parseInt(delStr, 10) || 0
    }
  }

  return {
    success: true,
    baseRef: ref,
    headRef,
    mergeBase,
    commitCount,
    files,
  }
}

