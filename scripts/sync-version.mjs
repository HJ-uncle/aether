import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

export function assertValidVersion(version) {
  if (typeof version !== 'string' || !SEMVER_RE.test(version.trim())) {
    throw new Error(`无效的版本号（需符合 SemVer，如 1.3.0）：${String(version ?? '')}`)
  }
  return version.trim()
}

/**
 * Update only the top-level `"version"` (and `packages[""].version` in lockfile v2/v3)
 * while preserving original formatting, line endings, and untouched dependency entries.
 */
export function updatePackageJsonVersion(filePath, targetVersion) {
  if (!existsSync(filePath)) return false
  const raw = readFileSync(filePath, 'utf8')
  const parsed = JSON.parse(raw)
  const isLockfile = typeof parsed.lockfileVersion === 'number'
  const currentTop = parsed.version
  const currentRootPkg = isLockfile ? parsed.packages?.['']?.version : undefined
  if (currentTop === targetVersion && (!isLockfile || currentRootPkg === undefined || currentRootPkg === targetVersion)) {
    return false
  }

  let updated = raw.replace(
    /^(\{\r?\n(?:[ \t]+"name":[^\r\n]+\r?\n)?[ \t]+"version":[ \t]*")([^"]+)(")/,
    `$1${targetVersion}$3`
  )
  if (isLockfile && currentRootPkg !== undefined) {
    updated = updated.replace(
      /("packages":[ \t]*\{\r?\n[ \t]+"":[ \t]*\{\r?\n(?:[ \t]+"name":[^\r\n]+\r?\n)?[ \t]+"version":[ \t]*")([^"]+)(")/,
      `$1${targetVersion}$3`
    )
  }

  const verified = JSON.parse(updated)
  if (verified.version !== targetVersion || (isLockfile && currentRootPkg !== undefined && verified.packages?.['']?.version !== targetVersion)) {
    throw new Error(`更新版本号失败，文件结构不符合预期：${filePath}`)
  }
  if (updated === raw) return false
  writeFileSync(filePath, updated, 'utf8')
  return true
}

export function syncWorkspaceVersions({
  appRoot,
  engineRoot = join(appRoot, 'engine'),
  targetVersion,
  syncLockfiles = true
}) {
  const appPkgPath = join(appRoot, 'package.json')
  const appPkg = JSON.parse(readFileSync(appPkgPath, 'utf8'))
  const version = assertValidVersion(targetVersion ?? appPkg.version)
  const changed = []

  const targets = [appPkgPath]
  if (syncLockfiles) targets.push(join(appRoot, 'package-lock.json'))

  if (engineRoot && existsSync(join(engineRoot, 'package.json'))) {
    const resolvedApp = realpathSync(appRoot)
    const resolvedDefaultEngine = existsSync(join(appRoot, 'engine')) ? realpathSync(join(appRoot, 'engine')) : null
    const resolvedEngine = realpathSync(engineRoot)
    const isRepoEngine = resolvedEngine === resolvedDefaultEngine || resolvedEngine.startsWith(resolvedApp)
    if (isRepoEngine) {
      targets.push(join(engineRoot, 'package.json'))
      if (syncLockfiles) targets.push(join(engineRoot, 'package-lock.json'))
    }
  }

  for (const file of targets) {
    if (updatePackageJsonVersion(file, version)) changed.push(file)
  }
  return { version, changed }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const appRoot = resolve(fileURLToPath(new URL('../', import.meta.url)))
  const rawArg = process.argv.slice(2).find((arg) => arg !== '--')
  try {
    const { version, changed } = syncWorkspaceVersions({
      appRoot,
      targetVersion: rawArg
    })
    if (changed.length === 0) {
      console.log(`[version] 前后端版本号已同步为 ${version}（无需修改）`)
    } else {
      console.log(`[version] 已将前后端版本号同步为 ${version}：\n  - ${changed.join('\n  - ')}`)
    }
  } catch (error) {
    console.error(`[version] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
