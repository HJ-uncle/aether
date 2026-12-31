import { tMain } from '../i18n'
import { app } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { parseEngineManifest, type EngineManifest } from './protocol'
import { selectRuntimeEntry } from './runtime-location'
import { canImportLocalRuntime } from './runtime-import-support'
import { preparePackagedRuntime } from './packaged-runtime'
import { localToolchainEnvironment } from '../local-toolchains'
import { resolveEngineGlobalDir } from './ffmpeg-paths'
import { developmentRuntimeEnvironment } from './development-runtime'
import { getActiveRuntimeId, getLocalRuntimeRoot } from './local-runtime-store'
import { getReadyBundledRuntimeRoot, hasBundledEngineArchive, hasBundledEngineManifest, readBundledEngineBundle } from './bundled-archive'

export interface ResolvedRuntime {
  nodePath: string
  entryPath: string
  root: string
  source: 'env' | 'bundled' | 'dev-sibling' | 'imported'
  version: string
  manifest: EngineManifest
}

export function enginePlatform(): string {
  return `${process.platform}-${process.arch}`
}

/**
 * The Engine's lightweight state is shared by every launcher through ~/.aether.
 * Only the associated coordination facts use SQLite; model/config/history bodies
 * are stored in the file backends selected by the Engine profile.
 */
export function engineGlobalDir(): string {
  return resolveEngineGlobalDir()
}

export function engineDataFile(): string {
  return process.env.AETHER_ASSOCIATED_DB?.trim() || join(engineGlobalDir(), 'state', 'associations.db')
}

export function engineHistoryDataDir(): string {
  return process.env.AETHER_HISTORY_DATA_DIR?.trim() || join(engineGlobalDir(), 'state', 'history.jsonl')
}

export function engineRollbackJournalFile(): string {
  return process.env.AETHER_ROLLBACK_JOURNAL_FILE?.trim() || join(engineGlobalDir(), 'state', 'rollback-journal.json')
}

/**
 * Forward only the shared Engine launch contract from the desktop host.
 *
 * The child Engine still resolves ~/.aether and <workspace>/.ae itself, so
 * desktop startup does not duplicate project configuration parsing. Explicit
 * operator values (for example AETHER_RUNTIME_PROFILE=full) must nevertheless
 * reach the child just like they do for the terminal and direct launchers.
 */
function inheritedLaunchContract(): Record<string, string> {
  const keys = [
    'AETHER_RUNTIME_PROFILE',
    'AETHER_CONFIG_PROFILE',
    'AETHER_MODEL_STORE',
    'AETHER_CONFIG_STORE',
    'AETHER_PROJECT_DOC_MAX_BYTES',
    'AETHER_PROJECT_DOC_FALLBACK_FILENAMES',
    'HISTORY_BACKEND',
    'AETHER_SQLITE_MODE',
    'AETHER_SQLITE_SCHEMA',
    'AETHER_PROJECT_CONFIG_MODE',
    'AETHER_ASSOCIATED_DB',
    'AETHER_HISTORY_DATA_DIR',
    'AETHER_ROLLBACK_JOURNAL_FILE',
    'AETHER_CACHE_DIAGNOSTICS_FILE',
    'ENABLE_LONG_TERM_MEMORY',
    'AETHER_CRON_ENABLED',
    'AUDIT_MAINTENANCE_ENABLED',
    'HISTORY_MAINTENANCE_ENABLED',
    'AETHER_WORKSPACE_RUNTIME',
    'AETHER_WORKSPACE_IMAGE',
    'DEFAULT_SECURITY_MODE',
    'OSM_MODE',
    'SKILLS_ROOT',
    'MAX_ITERATIONS',
    'TOKEN_BUDGET',
    'CONTEXT_WINDOW_BUDGET',
    'HISTORY_MAX_TOKENS',
    'TOOL_OUTPUT_MAX_CHARS',
    'SUBAGENT_ENABLED',
    'SUBAGENT_DEFAULT_MODEL',
    'SUBAGENT_REASONING_EFFORT',
    'SUBAGENT_INTERRUPTION_MESSAGE',
    'AETHER_FFMPEG_PATH',
    'AETHER_FFPROBE_PATH',
    'AETHER_FFMPEG_DISABLE_HOST_DISCOVERY',
  ] as const
  return Object.fromEntries(keys.flatMap(key => {
    const value = process.env[key]?.trim()
    return value ? [[key, value]] : []
  }))
}

export function legacyEngineDataFile(): string {
  return join(app.getPath('userData'), 'engine', '1.0.0', 'data', 'agent.db')
}

/** Resolve the standalone Node executable shipped in resources/toolchains (decoupled from the engine archive). */
export function resolveBundledToolchainNode(): string | null {
  const binary = process.platform === 'win32' ? 'node.exe' : 'node'
  const platform = enginePlatform()
  const candidates = [
    ...(process.resourcesPath ? [join(process.resourcesPath, 'toolchains', platform, 'node', binary)] : []),
    ...(!app.isPackaged ? [join(app.getAppPath(), 'resources', 'toolchains', platform, 'node', binary)] : [])
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Resolve the standalone typescript-language-server CLI shipped in resources/toolchains. */
export function resolveBundledTlsEntry(): string | null {
  const platform = enginePlatform()
  const candidates = [
    ...(process.resourcesPath ? [join(process.resourcesPath, 'toolchains', platform, 'typescript-language-server', 'lib', 'cli.mjs')] : []),
    ...(!app.isPackaged ? [join(app.getAppPath(), 'resources', 'toolchains', platform, 'typescript-language-server', 'lib', 'cli.mjs')] : [])
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Packaged applications must be self-contained; developer overrides only apply in development. */
export function resolveRuntime(): ResolvedRuntime | null {
  const userData = app.getPath('userData')
  const activeId = getActiveRuntimeId(userData)
  const platform = enginePlatform()
  const bundledRoot = app.isPackaged && !activeId
    ? getReadyBundledRuntimeRoot(process.resourcesPath, platform) ?? undefined
    : undefined
  const { entryPath, source } = selectRuntimeEntry({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    platform,
    override: process.env.AETHER_IDE_ENGINE_ENTRY,
    importedRoot: activeId ? getLocalRuntimeRoot(userData, activeId) : undefined,
    bundledRoot
  })

  if (!existsSync(entryPath)) {
    if (source === 'env') throw new Error(tMain('engRt.envEntryMissing', { entryPath }))
    if (source === 'imported') throw new Error(tMain('engRt.importedIncomplete'))
    return null
  }

  const manifestPath = join(dirname(entryPath), 'runtime', 'build-manifest.json')
  let manifest: EngineManifest
  try {
    manifest = parseEngineManifest(JSON.parse(readFileSync(manifestPath, 'utf-8')))
  } catch {
    if (source === 'imported') throw new Error(tMain('engRt.importedCorrupt'))
    if (source === 'bundled') throw new Error(tMain('engRt.bundledCorrupt'))
    throw new Error(tMain('engRt.devManifestMissing', { manifestPath }))
  }
  const root = dirname(dirname(entryPath))
  const binary = process.platform === 'win32' ? 'node.exe' : 'node'
  const rootNode = join(root, 'runtime', binary)
  let nodePath: string
  if (source === 'bundled') {
    nodePath = resolveBundledToolchainNode() ?? rootNode
  } else if (source === 'imported') {
    nodePath = existsSync(rootNode) ? rootNode : (resolveBundledToolchainNode() ?? rootNode)
  } else {
    nodePath = process.execPath
  }
  if (!existsSync(nodePath)) throw new Error(source === 'imported'
    ? tMain('engRt.importedMissingComp')
    : tMain('engRt.bundledMissingComp'))
  return {
    nodePath,
    entryPath,
    root,
    source,
    version: manifest.version,
    manifest
  }
}

/** True when a packaged installation carries a valid bundled engine archive waiting for first-launch unpacking. */
export function hasPendingBundledRuntime(): boolean {
  if (!app.isPackaged) return false
  if (getActiveRuntimeId(app.getPath('userData'))) return false
  const platform = enginePlatform()
  if (!hasBundledEngineArchive(process.resourcesPath, platform)) return false
  return Boolean(resolveBundledToolchainNode())
}

/** Verify that local embedded startup has either an unpacked/imported runtime or a valid bundled archive ready to unpack. */
export function assertLocalRuntimeAvailable(): void {
  if (app.isPackaged && !getActiveRuntimeId(app.getPath('userData'))) {
    const platform = enginePlatform()
    if (hasBundledEngineManifest(process.resourcesPath, platform)) {
      // Validate manifest eagerly so a corrupted bundle fails preflight before retiring a live remote connection.
      readBundledEngineBundle(process.resourcesPath, platform)
      if (!hasBundledEngineArchive(process.resourcesPath, platform)) {
        throw new Error(tMain('bundled.archiveMissing'))
      }
      if (!resolveBundledToolchainNode()) {
        throw new Error(tMain('engRt.bundledMissingComp'))
      }
      return
    }
  }
  requireLocalRuntime()
}

/** The import path is only an option on a supported client with its own trusted Node runtime. */
export function requireLocalRuntime(): ResolvedRuntime {
  const runtime = resolveRuntime()
  if (runtime) return runtime
  const external = tMain('engRt.externalHint')
  const canImport = canImportLocalRuntime()
  if (!app.isPackaged) {
    const importHint = canImport ? tMain('engRt.importHint') : ''
    throw new Error(tMain('engRt.notFoundDev', { importHint, externalHint: external }))
  }
  throw new Error(canImport ? tMain('engRt.notFoundImport', { externalHint: external })
    : tMain('engRt.notFoundPackaged', { externalHint: external }))
}

export async function runtimeEnvironment(runtime: ResolvedRuntime, selectedProject?: string): Promise<{ cwd: string; env: Record<string, string> }> {
  const standalone = runtime.source === 'bundled' || runtime.source === 'imported'
  const userData = app.getPath('userData')
  const config = standalone
    ? await preparePackagedRuntime(runtime.root, userData)
    : developmentRuntimeEnvironment(runtime.entryPath, userData)
  const project = selectedProject?.trim()
  const privateRoot = config.env.WORKSPACE_ROOT
  const globalDir = process.env.AETHER_GLOBAL_DIR?.trim() || config.env.AETHER_GLOBAL_DIR || engineGlobalDir()
  const stateDir = join(globalDir, 'state')
  return { cwd: config.cwd, env: {
    ...config.env,
    ...inheritedLaunchContract(),
    // Old engines still use WORKSPACE_ROOT for session storage. Only paired engines
    // consume the separate project hint for their startup .env and .ae configuration.
    AETHER_DESKTOP_PROJECT_CONFIG_ROOT: project && isAbsolute(project) ? resolve(project) : privateRoot,
    ...(process.env.AETHER_WORKSPACE_ROOT !== undefined ? { AETHER_WORKSPACE_ROOT: privateRoot } : {}),
    AETHER_GLOBAL_DIR: globalDir,
    AETHER_ASSOCIATED_DB: process.env.AETHER_ASSOCIATED_DB?.trim() || join(stateDir, 'associations.db'),
    AETHER_HISTORY_DATA_DIR: process.env.AETHER_HISTORY_DATA_DIR?.trim() || join(stateDir, 'history.jsonl'),
    AETHER_ROLLBACK_JOURNAL_FILE: process.env.AETHER_ROLLBACK_JOURNAL_FILE?.trim() || join(stateDir, 'rollback-journal.json'),
    ...localToolchainEnvironment('engine', standalone ? runtime.nodePath : undefined),
    // The engine and its internal services use the pinned executable independently of project commands.
    ...(standalone ? { AETHER_ENGINE_NODE: runtime.nodePath } : { ELECTRON_RUN_AS_NODE: '1' })
  } }
}

/** The engine owns the schema and success marker; retrying never imports conversation history. */
export async function migrateLegacyModels(
  runtime: ResolvedRuntime,
  encryptionKey: string,
  signal: AbortSignal
): Promise<void> {
  const source = legacyEngineDataFile()
  if (!existsSync(source)) return
  const entry = join(dirname(runtime.entryPath), 'storage', 'dev-migration.js')
  if (!existsSync(entry)) throw new Error(tMain('engRt.migrationEntryMissing'))
  const config = await runtimeEnvironment(runtime)
  try {
    await promisify(execFile)(
      runtime.nodePath,
      [entry, '--source-db', source, '--dest-db', engineDataFile()],
      {
        cwd: config.cwd,
        env: { ...process.env, ...config.env, ENCRYPTION_KEY: encryptionKey },
        signal,
        timeout: 30_000,
        windowsHide: true,
        maxBuffer: 64 * 1024
      }
    )
  } catch {
    signal.throwIfAborted()
    // execFile errors include stdout/stderr; never forward credential-related process output to IPC.
    throw new Error(tMain('engRt.migrationFailed'))
  }
}
