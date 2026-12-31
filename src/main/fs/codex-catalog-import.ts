import { tMain } from '../i18n'
import { open, realpath, stat } from 'node:fs/promises'
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { CODEX_MODEL_CATALOG_MAX_BYTES, readCodexModelCatalog, readCodexModelCatalogReference } from '../../shared/codex-model-catalog'
import type { CodexCatalogLookup } from '../../shared/model-catalog-import'

const configLimit = 512 * 1024
const choose = (message: string): CodexCatalogLookup => ({ status: 'choose', message })
const selectManually = (): string => tMain('codexCat.selectManually')

function inside(directory: string, file: string): boolean {
  const rel = relative(directory, file)
  return Boolean(rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function localFileName(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\u0000-\u001f]/.test(value)) return false
  // A config can name a network share, URL, device or alternate stream. Only a
  // file picked explicitly by the user may cross that boundary.
  return !/^[\\/]{2}|^[a-z][a-z\d+.\-]+:/i.test(value) && !value.replace(/^[a-z]:[\\/]/i, '').includes(':')
}

async function readBoundedText(file: string, limit: number): Promise<string | null> {
  if (!(await stat(file)).isFile()) return null
  const handle = await open(file, 'r')
  try {
    const details = await handle.stat()
    if (!details.isFile() || details.size > limit) return null
    const buffer = Buffer.alloc(details.size + 1)
    let size = 0
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null)
      if (!bytesRead) break
      size += bytesRead
    }
    // If the file changes during the read, don't parse a truncated document.
    return size === details.size ? buffer.toString('utf8', 0, size) : null
  } finally { await handle.close() }
}

/** Follow only the JSON actually named by the selected TOML, confined to its local
 * directory. Outside paths, including junctions/symlinks, can be picked manually. */
export async function readSelectedCodexCatalog(configPath: unknown, expected: unknown): Promise<CodexCatalogLookup> {
  if (!localFileName(configPath) || !isAbsolute(configPath) || extname(configPath).toLowerCase() !== '.toml') return choose(selectManually())
  if (!localFileName(expected) || extname(expected).toLowerCase() !== '.json') return choose(selectManually())
  try {
    const base = dirname(configPath), candidate = resolve(base, expected)
    if (!inside(base, candidate)) return choose(tMain('codexCat.outsideDir', { hint: selectManually() }))
    const configText = await readBoundedText(configPath, configLimit)
    if (!configText || readCodexModelCatalogReference(configText) !== expected) return choose(tMain('codexCat.configChanged'))
    const actualBase = await realpath(base), actual = await realpath(candidate)
    if (!inside(actualBase, actual) || extname(actual).toLowerCase() !== '.json') return choose(tMain('codexCat.outsideDir', { hint: selectManually() }))
    const text = await readBoundedText(actual, CODEX_MODEL_CATALOG_MAX_BYTES)
    if (text === null) return choose(tMain('codexCat.tooLarge'))
    try { return { status: 'loaded', models: readCodexModelCatalog(text) } }
    catch { return choose(tMain('codexCat.parseFailed')) }
  } catch {
    return choose(tMain('codexCat.notFound', { hint: selectManually() }))
  }
}
