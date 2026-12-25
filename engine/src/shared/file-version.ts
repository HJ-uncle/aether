import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** Absence is a version of its own, distinct from an existing empty file. */
export function hashFileContent(content: Buffer | string | null): string {
  return content === null ? 'missing' : `sha256:${createHash('sha256').update(content).digest('hex')}`
}

export function canonicalFilePathSync(filePath: string): string {
  const absolute = path.resolve(filePath)
  let cursor = absolute
  const suffix: string[] = []
  for (;;) {
    try {
      // Preserve the filesystem's spelling for I/O and user-visible change
      // records.  Windows paths are case-insensitive, but lower-casing this
      // value changes the name of a newly-created file (for example
      // `App.tsx` became `app.tsx`).  Case folding belongs only to the lock
      // identity below.
      return path.join(fs.realpathSync.native(cursor), ...suffix)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      // realpath also returns ENOENT for dangling symlinks. Treating such a link
      // as a missing regular file would lock the link name but write its target.
      try {
        if (fs.lstatSync(cursor).isSymbolicLink()) throw new Error('Cannot lock a dangling symbolic link')
      } catch (linkError) {
        if ((linkError as NodeJS.ErrnoException).code !== 'ENOENT') throw linkError
      }
      const parent = path.dirname(cursor)
      if (parent === cursor) throw error
      suffix.unshift(path.basename(cursor))
      cursor = parent
    }
  }
}

export async function canonicalFilePath(filePath: string): Promise<string> {
  return canonicalFilePathSync(filePath)
}

export async function canonicalFilePathAsync(filePath: string): Promise<string> {
  const absolute = path.resolve(filePath)
  let cursor = absolute
  const suffix: string[] = []
  for (;;) {
    try {
      return path.join(await fs.promises.realpath(cursor), ...suffix)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      try {
        if ((await fs.promises.lstat(cursor)).isSymbolicLink()) throw new Error('Cannot lock a dangling symbolic link')
      } catch (linkError) {
        if ((linkError as NodeJS.ErrnoException).code !== 'ENOENT') throw linkError
      }
      const parent = path.dirname(cursor)
      if (parent === cursor) throw error
      suffix.unshift(path.basename(cursor))
      cursor = parent
    }
  }
}

export interface FileVersion { content: Buffer | null; hash: string }

const STREAM_HASH_THRESHOLD_BYTES = 2 * 1024 * 1024

export function readFileVersionSync(filePath: string): FileVersion {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) throw new Error('Path is not a regular file')
    const content = fs.readFileSync(filePath)
    return { content, hash: hashFileContent(content) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { content: null, hash: hashFileContent(null) }
    throw error
  }
}

export async function readFileVersion(filePath: string): Promise<FileVersion> {
  return readFileVersionSync(filePath)
}

/** Compute a file's SHA-256 without blocking the event loop or holding large buffers in memory. */
export async function readFileHashAsync(filePath: string): Promise<string> {
  try {
    const stat = await fs.promises.stat(filePath)
    if (!stat.isFile()) throw new Error('Path is not a regular file')
    if (stat.size === 0) return hashFileContent('')
    if (stat.size <= STREAM_HASH_THRESHOLD_BYTES) {
      return hashFileContent(await fs.promises.readFile(filePath))
    }
    return await new Promise<string>((resolve, reject) => {
      const digest = createHash('sha256')
      const stream = fs.createReadStream(filePath)
      stream.on('data', chunk => digest.update(chunk))
      stream.on('error', reject)
      stream.on('end', () => resolve(`sha256:${digest.digest('hex')}`))
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw error
  }
}

/** Check whether a regular file exists on disk without hashing its bytes. */
export async function probeFilePresenceAsync(filePath: string): Promise<'missing' | 'present'> {
  try {
    const stat = await fs.promises.stat(filePath)
    if (!stat.isFile()) throw new Error('Path is not a regular file')
    return 'present'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw error
  }
}

const lockTails = new Map<string, Promise<void>>()

function lockKeyFor(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

export function hasActiveFileLock(filePath: string): boolean {
  return lockTails.has(lockKeyFor(path.resolve(filePath)))
}

async function acquire(key: string): Promise<{ release: () => void; contended: boolean }> {
  const existing = lockTails.get(key)
  const previous = existing ?? Promise.resolve()
  let release!: () => void
  const held = new Promise<void>(done => { release = done })
  const tail = previous.then(() => held)
  lockTails.set(key, tail)
  await previous
  return {
    contended: existing !== undefined,
    release: () => {
      release()
      if (lockTails.get(key) === tail) lockTails.delete(key)
    }
  }
}

/** All writers and reverts share a process-local lock order, including path aliases. */
export async function withFileLocks<T>(
  paths: readonly string[],
  action: (canonicalPaths: readonly string[]) => Promise<T>
): Promise<T> {
  const canonicalPaths = paths.map(canonicalFilePathSync)
  // Lock identity is case-insensitive on Windows; the paths passed to the
  // callback retain their real spelling so writes and change records do too.
  const keys = [...new Set(canonicalPaths.map(lockKeyFor))].sort()
  const releases: Array<() => void> = []
  try {
    for (const key of keys) releases.push((await acquire(key)).release)
    if (paths.some((filePath, index) => lockKeyFor(canonicalFilePathSync(filePath)) !== lockKeyFor(canonicalPaths[index]))) {
      throw new Error('File path target changed while waiting for its lock')
    }
    return await action(canonicalPaths)
  } finally {
    for (const release of releases.reverse()) release()
  }
}

/** Non-blocking lock acquisition for read-heavy projections (e.g. listNet). */
export async function withFileLocksAsync<T>(
  paths: readonly string[],
  action: (canonicalPaths: readonly string[], meta: { contended: boolean }) => Promise<T>
): Promise<T> {
  const canonicalPaths = await Promise.all(paths.map(canonicalFilePathAsync))
  const keys = [...new Set(canonicalPaths.map(lockKeyFor))].sort()
  const releases: Array<() => void> = []
  let contended = false
  try {
    for (const key of keys) {
      const acquired = await acquire(key)
      if (acquired.contended) contended = true
      releases.push(acquired.release)
    }
    const verified = await Promise.all(paths.map(canonicalFilePathAsync))
    if (verified.some((filePath, index) => lockKeyFor(filePath) !== lockKeyFor(canonicalPaths[index]))) {
      throw new Error('File path target changed while waiting for its lock')
    }
    return await action(canonicalPaths, { contended })
  } finally {
    for (const release of releases.reverse()) release()
  }
}
