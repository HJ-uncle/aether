import { tMain } from '../i18n'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import type { CookiesSetDetails, Session } from 'electron'
import type {
  ChromeCookieSyncDiagnosis,
  ChromeCookieSyncRequest,
  ChromeCookieSyncResult,
  ChromeCookieSyncStatus
} from '../../shared/browser'
import { detectInstalledExternalBrowsers } from './external-chrome'

export const CHROME_COOKIE_SYNC_HOST_NAME = 'io.github.aether.cookie_sync'
export const CHROME_COOKIE_SYNC_EXTENSION_ID = 'kbmdegcmblalgchhbhlmmmfiiejbiboa'
export const CHROME_COOKIE_SYNC_PROTOCOL_VERSION = 1

const MAX_PIPE_FRAME_BYTES = 32 * 1024 * 1024
const CHROME_NM_REG_KEY = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${CHROME_COOKIE_SYNC_HOST_NAME}`
const EDGE_NM_REG_KEY = `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${CHROME_COOKIE_SYNC_HOST_NAME}`

export interface ExtensionRawCookie {
  domain: string
  hostOnly?: boolean
  name: string
  value: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  session?: boolean
  expirationDate?: number
  sameSite?: string
}

export interface ChromiumExtensionInstallInspection {
  installed: boolean
  enabled: boolean
  disabled: boolean
  browser?: 'chrome' | 'msedge'
  profile?: string
}

export interface ChromeExtensionSyncOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  stateDir?: string
  hostExecutablePath?: string
  extensionDir?: string
  userDataDirs?: Partial<Record<'chrome' | 'msedge', string>>
  isBrowserRunning?: (browser: 'chrome' | 'msedge') => boolean
  getTargetSession?: () => Pick<Session, 'cookies'>
  onCookiesPushed?: (domains: string[], imported: number) => void
  registryWriter?: (regKey: string, manifestPath: string) => void
  registryReader?: (regKey: string) => string | null
  autoRegister?: boolean
}

interface ActiveConnection {
  socket: net.Socket
  authenticated: boolean
  extensionConnected: boolean
  extensionVersion?: string
  buffer: Buffer
}

interface PendingRpc {
  resolve: (message: Record<string, unknown>) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

function isRegularFile(filePath: string): boolean {
  try {
    const stat = lstatSync(filePath)
    return stat.isFile() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

export function normalizeDomainAllowlist(allowlist?: readonly string[]): string[] {
  if (!allowlist || allowlist.length === 0) return []
  const out = new Set<string>()
  for (const item of allowlist) {
    const cleaned = item.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
    if (cleaned) out.add(cleaned)
  }
  return [...out]
}

export function matchesDomainAllowlist(cookieDomain: string, normalizedAllowlist: readonly string[]): boolean {
  if (normalizedAllowlist.length === 0) return true
  const host = cookieDomain.trim().toLowerCase().replace(/^\.+/, '')
  if (!host) return false
  return normalizedAllowlist.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))
}

function mapExtensionSameSite(raw?: string): CookiesSetDetails['sameSite'] {
  switch (raw) {
    case 'no_restriction':
      return 'no_restriction'
    case 'lax':
      return 'lax'
    case 'strict':
      return 'strict'
    default:
      return 'unspecified'
  }
}

/**
 * Converts a `chrome.cookies.Cookie` payload into Electron `CookiesSetDetails`.
 * Preserves host-only semantics (critical for `__Host-*` login cookies) by omitting `domain`
 * when `hostOnly` is true or `domain` has no leading dot.
 */
export function toElectronCookieDetails(cookie: ExtensionRawCookie): CookiesSetDetails {
  const rawDomain = (cookie.domain ?? '').trim()
  const isDomainCookie = cookie.hostOnly === false && rawDomain.startsWith('.')
  const cleanHost = rawDomain.replace(/^\.+/, '')
  if (!cleanHost) {
    throw new Error(tMain('chromeSync.missingDomain'))
  }
  const path = cookie.path && cookie.path.startsWith('/') ? cookie.path : '/'
  const sameSite = mapExtensionSameSite(cookie.sameSite)
  const requiresHttps =
    Boolean(cookie.secure) ||
    sameSite === 'no_restriction' ||
    cookie.name.startsWith('__Secure-') ||
    cookie.name.startsWith('__Host-')
  const scheme = requiresHttps ? 'https' : 'http'
  const url = `${scheme}://${cleanHost}${path}`

  const details: CookiesSetDetails = {
    url,
    name: cookie.name,
    value: cookie.value ?? '',
    path,
    secure: requiresHttps,
    httpOnly: Boolean(cookie.httpOnly),
    sameSite
  }
  if (isDomainCookie && !cookie.name.startsWith('__Host-')) {
    details.domain = rawDomain
  }
  if (!cookie.session && typeof cookie.expirationDate === 'number' && Number.isFinite(cookie.expirationDate)) {
    details.expirationDate = cookie.expirationDate
  }
  return details
}

export async function applySyncedCookiesToSession(
  targetSession: Pick<Session, 'cookies'>,
  cookies: readonly ExtensionRawCookie[],
  options?: {
    domains?: readonly string[]
    discovered?: number
    skippedExpired?: number
    skippedFiltered?: number
    nowSeconds?: () => number
  }
): Promise<ChromeCookieSyncResult> {
  const allowlist = normalizeDomainAllowlist(options?.domains)
  const nowSec = (options?.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))()

  let imported = 0
  let failed = 0
  let skippedExpired = options?.skippedExpired ?? 0
  let skippedFiltered = options?.skippedFiltered ?? 0
  const importedDomains = new Set<string>()

  for (const cookie of cookies) {
    if (!cookie || typeof cookie.domain !== 'string' || typeof cookie.name !== 'string' || !cookie.name) {
      failed += 1
      continue
    }
    if (!matchesDomainAllowlist(cookie.domain, allowlist)) {
      skippedFiltered += 1
      continue
    }
    if (
      !cookie.session &&
      typeof cookie.expirationDate === 'number' &&
      Number.isFinite(cookie.expirationDate) &&
      cookie.expirationDate <= nowSec
    ) {
      skippedExpired += 1
      continue
    }
    try {
      await targetSession.cookies.set(toElectronCookieDetails(cookie))
      imported += 1
      importedDomains.add(cookie.domain.replace(/^\.+/, '').toLowerCase())
    } catch {
      failed += 1
    }
  }

  const discovered = options?.discovered ?? cookies.length
  const status: ChromeCookieSyncResult['status'] =
    imported === 0 && failed === 0
      ? 'no-data'
      : imported > 0 && failed === 0
        ? 'success'
        : imported > 0
          ? 'partial-success'
          : 'failed'

  return {
    status,
    discovered,
    imported,
    skippedExpired,
    skippedFiltered,
    failed,
    domainsImported: importedDomains.size,
    ...(status === 'failed' && failed > 0 ? { error: tMain('chromeSync.writeFailed') } : {})
  }
}

export function resolveChromeCookieHostPath(explicitPath?: string): string | undefined {
  const candidates: string[] = []
  if (explicitPath) candidates.push(explicitPath)
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'chrome-cookie-host.exe'))
  }
  candidates.push(join(process.cwd(), 'resources', 'chrome-cookie-host.exe'))
  for (const candidate of candidates) {
    if (isRegularFile(candidate)) return candidate
  }
  return undefined
}

export function resolveChromeCookieExtensionDir(explicitDir?: string): string {
  const candidates: string[] = []
  if (explicitDir) candidates.push(explicitDir)
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'extensions', 'chrome-cookie-sync'))
  }
  candidates.push(join(process.cwd(), 'extensions', 'chrome-cookie-sync'))
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'manifest.json'))) return candidate
  }
  return candidates[candidates.length - 1]
}

function isDirectoryPath(targetPath: string): boolean {
  try {
    return statSync(targetPath).isDirectory()
  } catch {
    return false
  }
}

function readJsonFileSafely(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function extractDisableReasons(raw: unknown): number[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is number => typeof item === 'number' && item !== 0)
  }
  if (typeof raw === 'number' && raw !== 0) {
    return [raw]
  }
  return []
}

function listOrderedChromiumProfiles(userDataDir: string): string[] {
  if (!isDirectoryPath(userDataDir)) return []
  const ordered: string[] = []
  const seen = new Set<string>()
  const pushIfUsable = (name: unknown): void => {
    if (typeof name !== 'string' || !name || seen.has(name)) return
    const profilePath = join(userDataDir, name)
    if (
      existsSync(join(profilePath, 'Preferences')) ||
      existsSync(join(profilePath, 'Secure Preferences'))
    ) {
      seen.add(name)
      ordered.push(name)
    }
  }

  const localState = readJsonFileSafely(join(userDataDir, 'Local State'))
  const profileMeta = localState?.profile
  if (profileMeta && typeof profileMeta === 'object' && !Array.isArray(profileMeta)) {
    const meta = profileMeta as Record<string, unknown>
    pushIfUsable(meta.last_used)
    if (Array.isArray(meta.last_active_profiles)) {
      for (const item of meta.last_active_profiles) pushIfUsable(item)
    }
  }

  try {
    const entries = readdirSync(userDataDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/.test(entry.name)))
      .map((entry) => entry.name)
      .sort()
    for (const name of entries) pushIfUsable(name)
  } catch {
    /* ignore unreadable directory */
  }
  return ordered
}

function inspectExtensionInProfile(
  profilePath: string,
  extensionId: string
): { installed: boolean; enabled: boolean; disabled: boolean } {
  let registered = false
  let state: number | null = null
  let unpackedPath: string | null = null
  let disableReasons: number[] = []

  // Windows Chromium stores extension settings in Secure Preferences first, falling back to Preferences.
  for (const fileName of ['Secure Preferences', 'Preferences']) {
    const prefs = readJsonFileSafely(join(profilePath, fileName))
    const extensions = prefs?.extensions
    if (!extensions || typeof extensions !== 'object' || Array.isArray(extensions)) continue
    const settings = (extensions as Record<string, unknown>).settings
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) continue
    const entry = (settings as Record<string, unknown>)[extensionId]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue

    const record = entry as Record<string, unknown>
    registered = true
    state = typeof record.state === 'number' ? record.state : null
    unpackedPath = typeof record.path === 'string' && record.path.trim() ? record.path : null
    disableReasons = extractDisableReasons(record.disable_reasons)
    break
  }

  const packedDir = join(profilePath, 'Extensions', extensionId)
  let packedInstalled = false
  if (isDirectoryPath(packedDir)) {
    try {
      packedInstalled = readdirSync(packedDir, { withFileTypes: true }).some((entry) => entry.isDirectory())
    } catch {
      packedInstalled = false
    }
  }

  const unpackedInstalled = unpackedPath !== null && isDirectoryPath(unpackedPath)
  const installed = packedInstalled || unpackedInstalled
  const disabled = state === 0 || disableReasons.length > 0
  const enabled = installed && registered && !disabled
  return { installed, enabled, disabled }
}

/**
 * Read-only inspection of Chrome / Edge plaintext Preferences & Secure Preferences.
 * Never modifies browser files and requires no elevation.
 */
export function inspectChromiumExtensionInstall(options: {
  extensionId?: string
  env?: NodeJS.ProcessEnv
  userDataDirs?: Partial<Record<'chrome' | 'msedge', string>>
} = {}): ChromiumExtensionInstallInspection {
  const extensionId = options.extensionId ?? CHROME_COOKIE_SYNC_EXTENSION_ID
  const localAppData = options.env?.LOCALAPPDATA ?? process.env.LOCALAPPDATA ?? ''
  const roots: Array<{ browser: 'chrome' | 'msedge'; dir: string }> = []

  const chromeDir =
    options.userDataDirs?.chrome ??
    (localAppData ? join(localAppData, 'Google', 'Chrome', 'User Data') : '')
  const edgeDir =
    options.userDataDirs?.msedge ??
    (localAppData ? join(localAppData, 'Microsoft', 'Edge', 'User Data') : '')

  if (chromeDir) roots.push({ browser: 'chrome', dir: chromeDir })
  if (edgeDir) roots.push({ browser: 'msedge', dir: edgeDir })

  let disabledMatch: ChromiumExtensionInstallInspection | null = null

  for (const root of roots) {
    const profiles = listOrderedChromiumProfiles(root.dir)
    for (const profile of profiles) {
      const result = inspectExtensionInProfile(join(root.dir, profile), extensionId)
      if (result.enabled) {
        return {
          installed: true,
          enabled: true,
          disabled: false,
          browser: root.browser,
          profile
        }
      }
      if (result.installed && !disabledMatch) {
        disabledMatch = {
          installed: true,
          enabled: false,
          disabled: true,
          browser: root.browser,
          profile
        }
      }
    }
  }

  return disabledMatch ?? { installed: false, enabled: false, disabled: false }
}

function defaultIsBrowserRunning(browser: 'chrome' | 'msedge'): boolean {
  if (process.platform !== 'win32') return false
  const imageName = browser === 'msedge' ? 'msedge.exe' : 'chrome.exe'
  try {
    const output = execFileSync('tasklist.exe', ['/FI', `IMAGENAME eq ${imageName}`, '/FO', 'CSV', '/NH'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    return output.toLowerCase().includes(`"${imageName}"`)
  } catch {
    return false
  }
}

function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.LOCALAPPDATA || process.cwd()
  return join(base, 'Aether', 'chrome-cookie-sync')
}

function defaultRegistryWriter(regKey: string, manifestPath: string): void {
  execFileSync('reg.exe', ['add', regKey, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], {
    windowsHide: true,
    stdio: 'ignore'
  })
}

function defaultRegistryReader(regKey: string): string | null {
  try {
    const output = execFileSync('reg.exe', ['query', regKey, '/ve'], {
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const match = /REG_SZ\s+(.+)$/im.exec(output)
    return match ? match[1].trim() : null
  } catch {
    return null
  }
}

function writePipeJson(socket: net.Socket, payload: Record<string, unknown>): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  if (body.length > MAX_PIPE_FRAME_BYTES) {
    throw new Error(tMain('chromeSync.msgTooLarge'))
  }
  const header = Buffer.alloc(4)
  header.writeUInt32LE(body.length, 0)
  socket.write(Buffer.concat([header, body]))
}

/**
 * Unprivileged Native Messaging bridge server for syncing cookies from the Aether Chrome extension
 * directly into Electron's `persist:aether-browser` session. No UAC, no admin rights, no SQLite lock.
 */
export class ChromeExtensionCookieSync {
  private readonly platform: NodeJS.Platform
  private readonly stateDir: string
  private readonly runtimeFilePath: string
  private readonly manifestFilePath: string
  private readonly pipeName: string
  private readonly token: string
  private readonly registryWriter: (regKey: string, manifestPath: string) => void
  private readonly registryReader: (regKey: string) => string | null
  private readonly isBrowserRunningFn: (browser: 'chrome' | 'msedge') => boolean
  private readonly runningCache = new Map<'chrome' | 'msedge', { value: boolean; at: number }>()

  private server: net.Server | null = null
  private started = false
  private disposed = false
  private connection: ActiveConnection | null = null
  private nextRpcId = 1
  private readonly pending = new Map<number, PendingRpc>()
  private lastError: string | undefined

  constructor(private readonly options: ChromeExtensionSyncOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.stateDir = options.stateDir ?? defaultStateDir(options.env)
    this.runtimeFilePath = join(this.stateDir, 'runtime.json')
    this.manifestFilePath = join(this.stateDir, `${CHROME_COOKIE_SYNC_HOST_NAME}.json`)
    this.pipeName = `aether-cookie-sync-${randomBytes(10).toString('hex')}`
    this.token = randomBytes(32).toString('hex')
    this.registryWriter = options.registryWriter ?? defaultRegistryWriter
    this.registryReader = options.registryReader ?? defaultRegistryReader
    this.isBrowserRunningFn = options.isBrowserRunning ?? defaultIsBrowserRunning
  }

  private checkBrowserRunning(browser: 'chrome' | 'msedge'): boolean {
    if (this.options.isBrowserRunning) {
      return this.isBrowserRunningFn(browser)
    }
    const now = Date.now()
    const cached = this.runningCache.get(browser)
    if (cached && now - cached.at < 1000) return cached.value
    const value = this.isBrowserRunningFn(browser)
    this.runningCache.set(browser, { value, at: now })
    return value
  }

  getRuntimeFilePath(): string {
    return this.runtimeFilePath
  }

  getExtensionDir(): string {
    return resolveChromeCookieExtensionDir(this.options.extensionDir)
  }

  openChromeExtensionsPage(preferredBrowser?: 'chrome' | 'msedge'): {
    openedChrome: boolean
    extensionsUrl: string
  } {
    const defaultUrl = preferredBrowser === 'msedge' ? 'edge://extensions' : 'chrome://extensions'
    const defaultResult = { openedChrome: false, extensionsUrl: defaultUrl }
    if (this.platform !== 'win32') return defaultResult
    const installed = detectInstalledExternalBrowsers()
    const browser =
      (preferredBrowser ? installed.find((item) => item.channel === preferredBrowser) : undefined) ??
      installed.find((item) => item.channel === 'chrome') ??
      installed[0]
    if (!browser) return defaultResult
    const extensionsUrl = browser.channel === 'msedge' ? 'edge://extensions' : 'chrome://extensions'
    try {
      // Chromium intentionally strips chrome:// URLs from external CLI invocations and falls back
      // to a New Tab; open a clean New Tab (address bar focused) and pair with clipboard copy.
      const child = spawn(browser.executablePath, ['--new-tab'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false
      })
      child.unref()
      return { openedChrome: true, extensionsUrl }
    } catch {
      return { openedChrome: false, extensionsUrl }
    }
  }

  isExtensionConnected(): boolean {
    return Boolean(this.connection?.authenticated && this.connection?.extensionConnected && !this.connection.socket.destroyed)
  }

  /**
   * The native host reads runtime.json before it can find our pipe. Another Aether build
   * sharing %LOCALAPPDATA% may overwrite or remove that file while this pipe stays alive,
   * so every start/check re-materializes it when it no longer describes this process.
   */
  private ensureRuntimeFile(): void {
    try {
      const current = readJsonFileSafely(this.runtimeFilePath)
      if (current?.pipeName === this.pipeName && current?.token === this.token && current?.parentPid === process.pid) return
    } catch {
      /* rewrite below */
    }
    try {
      mkdirSync(this.stateDir, { recursive: true })
      writeFileSync(
        this.runtimeFilePath,
        JSON.stringify({
          pipeName: this.pipeName,
          token: this.token,
          parentPid: process.pid,
          version: CHROME_COOKIE_SYNC_PROTOCOL_VERSION
        }),
        'utf8'
      )
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
    }
  }

  async ensureStarted(): Promise<void> {
    if (this.disposed || this.platform !== 'win32') return
    if (this.started) {
      this.ensureRuntimeFile()
      return
    }
    this.started = true

    if (this.options.autoRegister !== false) {
      try {
        this.registerNativeHost()
      } catch {
        /* Host may not be compiled in isolated unit tests; surface via getStatus(). */
      }
    }

    mkdirSync(this.stateDir, { recursive: true })
    const pipeAddress = `\\\\.\\pipe\\${this.pipeName}`
    const server = net.createServer((socket) => this.handleIncomingSocket(socket))
    this.server = server

    await new Promise<void>((resolvePromise, reject) => {
      server.once('error', (err) => {
        this.started = false
        this.lastError = err.message
        reject(err)
      })
      server.listen(pipeAddress, () => {
        server.removeAllListeners('error')
        server.on('error', (err) => {
          this.lastError = err.message
        })
        resolvePromise()
      })
    })

    this.ensureRuntimeFile()
  }

  registerNativeHost(): ChromeCookieSyncStatus {
    if (this.platform !== 'win32') {
      throw new Error(tMain('chromeSync.winOnly'))
    }
    const hostExe = resolveChromeCookieHostPath(this.options.hostExecutablePath)
    if (!hostExe) {
      throw new Error(
        tMain('chromeSync.missingHostExe')
      )
    }

    mkdirSync(this.stateDir, { recursive: true })
    const manifest = {
      name: CHROME_COOKIE_SYNC_HOST_NAME,
      description: 'Aether Chrome Cookie Sync Native Messaging Host',
      path: hostExe,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${CHROME_COOKIE_SYNC_EXTENSION_ID}/`]
    }
    writeFileSync(this.manifestFilePath, JSON.stringify(manifest, null, 2), 'utf8')

    this.registryWriter(CHROME_NM_REG_KEY, this.manifestFilePath)
    try {
      this.registryWriter(EDGE_NM_REG_KEY, this.manifestFilePath)
    } catch {
      /* Edge key registration is best-effort. */
    }
    this.lastError = undefined
    return this.getStatus()
  }

  getStatus(): ChromeCookieSyncStatus {
    const supported = this.platform === 'win32'
    const hostExecutablePath = resolveChromeCookieHostPath(this.options.hostExecutablePath)
    const extensionDir = this.getExtensionDir()
    const extensionConnected = this.isExtensionConnected()
    let hostRegistered = false

    if (supported && existsSync(this.manifestFilePath) && hostExecutablePath) {
      const registeredPath = this.registryReader(CHROME_NM_REG_KEY)
      hostRegistered =
        typeof registeredPath === 'string' &&
        registeredPath.toLowerCase() === this.manifestFilePath.toLowerCase()
    }

    const inspection: ChromiumExtensionInstallInspection = supported
      ? inspectChromiumExtensionInstall({
          extensionId: CHROME_COOKIE_SYNC_EXTENSION_ID,
          env: this.options.env,
          userDataDirs: this.options.userDataDirs
        })
      : { installed: false, enabled: false, disabled: false }

    const detectedBrowser = inspection.browser
    const browserRunning = supported
      ? extensionConnected ||
        (detectedBrowser
          ? this.checkBrowserRunning(detectedBrowser)
          : this.checkBrowserRunning('chrome') || this.checkBrowserRunning('msedge'))
      : false

    let diagnosis: ChromeCookieSyncDiagnosis
    if (!supported) {
      diagnosis = 'unsupported'
    } else if (extensionConnected) {
      diagnosis = 'connected'
    } else if (inspection.installed && !inspection.enabled) {
      diagnosis = 'extension_disabled'
    } else if (inspection.installed && inspection.enabled && !browserRunning) {
      diagnosis = 'chrome_not_running'
    } else if (inspection.installed && inspection.enabled && browserRunning) {
      diagnosis = 'extension_sleeping'
    } else {
      diagnosis = 'extension_not_installed'
    }

    return {
      supported,
      hostRegistered,
      extensionConnected,
      diagnosis,
      browserRunning,
      extensionInstalled: extensionConnected || inspection.installed,
      extensionEnabled: extensionConnected || inspection.enabled,
      ...(detectedBrowser ? { detectedBrowser } : {}),
      ...(inspection.profile ? { detectedProfile: inspection.profile } : {}),
      ...(this.connection?.extensionVersion ? { extensionVersion: this.connection.extensionVersion } : {}),
      extensionDir,
      ...(hostExecutablePath ? { hostExecutablePath } : {}),
      manifestPath: this.manifestFilePath,
      extensionId: CHROME_COOKIE_SYNC_EXTENSION_ID,
      ...(this.lastError ? { lastError: this.lastError } : {})
    }
  }

  async syncCookies(
    targetSession: Pick<Session, 'cookies'>,
    request: ChromeCookieSyncRequest = {}
  ): Promise<ChromeCookieSyncResult> {
    await this.ensureStarted()

    if (!this.isExtensionConnected() || !this.connection) {
      return {
        status: 'not_connected',
        discovered: 0,
        imported: 0,
        skippedExpired: 0,
        skippedFiltered: 0,
        failed: 0,
        domainsImported: 0,
        error: tMain('chromeSync.notConnected')
      }
    }

    const domains = normalizeDomainAllowlist(request.domains)
    let response: Record<string, unknown>
    try {
      response = await this.sendRpc('get_cookies', { domains }, 15000)
    } catch (error) {
      return {
        status: 'failed',
        discovered: 0,
        imported: 0,
        skippedExpired: 0,
        skippedFiltered: 0,
        failed: 0,
        domainsImported: 0,
        error: error instanceof Error ? error.message : String(error)
      }
    }

    if (response.ok !== true) {
      return {
        status: 'failed',
        discovered: 0,
        imported: 0,
        skippedExpired: 0,
        skippedFiltered: 0,
        failed: 0,
        domainsImported: 0,
        error: typeof response.error === 'string' ? response.error : tMain('chromeSync.readFailed')
      }
    }

    const cookies = Array.isArray(response.cookies) ? (response.cookies as ExtensionRawCookie[]) : []
    return await applySyncedCookiesToSession(targetSession, cookies, {
      domains,
      discovered: typeof response.discovered === 'number' ? response.discovered : cookies.length,
      skippedExpired: typeof response.skippedExpired === 'number' ? response.skippedExpired : 0,
      skippedFiltered: typeof response.skippedFiltered === 'number' ? response.skippedFiltered : 0
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.rejectAllPending(new Error(tMain('browserSvc.disposed')))
    try {
      this.connection?.socket.destroy()
    } catch {
      /* ignore */
    }
    this.connection = null
    try {
      this.server?.close()
    } catch {
      /* ignore */
    }
    this.server = null
    try {
      rmSync(this.runtimeFilePath, { force: true })
    } catch {
      /* ignore */
    }
  }

  private handleIncomingSocket(socket: net.Socket): void {
    const conn: ActiveConnection = {
      socket,
      authenticated: false,
      extensionConnected: false,
      buffer: Buffer.alloc(0)
    }

    socket.on('data', (chunk: Buffer) => this.onSocketData(conn, chunk))
    socket.on('error', () => this.onSocketClosed(conn))
    socket.on('close', () => this.onSocketClosed(conn))
  }

  private onSocketData(conn: ActiveConnection, chunk: Buffer): void {
    conn.buffer = Buffer.concat([conn.buffer, chunk])
    while (conn.buffer.length >= 4) {
      const length = conn.buffer.readUInt32LE(0)
      if (length <= 0 || length > MAX_PIPE_FRAME_BYTES) {
        conn.socket.destroy()
        return
      }
      if (conn.buffer.length < 4 + length) return
      const body = conn.buffer.subarray(4, 4 + length).toString('utf8')
      conn.buffer = conn.buffer.subarray(4 + length)

      let msg: Record<string, unknown>
      try {
        const parsed = JSON.parse(body) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          conn.socket.destroy()
          return
        }
        msg = parsed as Record<string, unknown>
      } catch {
        conn.socket.destroy()
        return
      }

      this.handleMessage(conn, msg)
    }
  }

  private handleMessage(conn: ActiveConnection, msg: Record<string, unknown>): void {
    if (!conn.authenticated) {
      if (
        msg.op !== 'host_hello' ||
        msg.version !== CHROME_COOKIE_SYNC_PROTOCOL_VERSION ||
        typeof msg.token !== 'string'
      ) {
        conn.socket.destroy()
        return
      }
      const expected = Buffer.from(this.token, 'utf8')
      const actual = Buffer.from(msg.token, 'utf8')
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        conn.socket.destroy()
        return
      }

      conn.authenticated = true
      if (this.connection && this.connection !== conn) {
        try {
          this.connection.socket.destroy()
        } catch {
          /* ignore */
        }
      }
      this.connection = conn
      this.lastError = undefined
      return
    }

    const op = typeof msg.op === 'string' ? msg.op : ''
    if (op === 'ext_hello') {
      conn.extensionConnected = true
      conn.extensionVersion = typeof msg.extensionVersion === 'string' ? msg.extensionVersion : undefined
      try {
        writePipeJson(conn.socket, { op: 'host_welcome', version: CHROME_COOKIE_SYNC_PROTOCOL_VERSION })
      } catch {
        /* ignore */
      }
      return
    }

    if (op === 'res' && typeof msg.id === 'number') {
      const pending = this.pending.get(msg.id)
      if (!pending) return
      this.pending.delete(msg.id)
      clearTimeout(pending.timer)
      pending.resolve(msg)
      return
    }

    if (op === 'push_cookies') {
      conn.extensionConnected = true
      void this.handlePushCookies(conn, msg)
    }
  }

  private async handlePushCookies(conn: ActiveConnection, msg: Record<string, unknown>): Promise<void> {
    const id = typeof msg.id === 'number' ? msg.id : undefined
    const targetSession = this.options.getTargetSession?.()
    if (!targetSession) {
      if (id !== undefined) {
        try {
          writePipeJson(conn.socket, { op: 'push_ack', id, ok: false, error: tMain('chromeSync.sessionNotReady') })
        } catch {
          /* ignore */
        }
      }
      return
    }
    const domains = Array.isArray(msg.domains)
      ? msg.domains.filter((item): item is string => typeof item === 'string')
      : []
    const cookies = Array.isArray(msg.cookies) ? (msg.cookies as ExtensionRawCookie[]) : []
    const result = await applySyncedCookiesToSession(targetSession, cookies, { domains })
    if (result.imported > 0) {
      this.options.onCookiesPushed?.(domains, result.imported)
    }
    if (id !== undefined) {
      try {
        writePipeJson(conn.socket, {
          op: 'push_ack',
          id,
          ok: result.status === 'success' || result.status === 'partial-success' || result.status === 'no-data',
          imported: result.imported,
          domainsImported: result.domainsImported,
          ...(result.error ? { error: result.error } : {})
        })
      } catch {
        /* ignore */
      }
    }
  }

  private onSocketClosed(conn: ActiveConnection): void {
    if (this.connection !== conn) return
    this.connection = null
    this.rejectAllPending(new Error(tMain('chromeSync.disconnected')))
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(error)
    }
  }

  private async sendRpc(
    op: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<Record<string, unknown>> {
    const conn = this.connection
    if (!conn || !conn.authenticated || !conn.extensionConnected || conn.socket.destroyed) {
      throw new Error(tMain('chromeSync.extNotConnected'))
    }
    const id = this.nextRpcId++
    return await new Promise<Record<string, unknown>>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(tMain('chromeSync.timeout')))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolvePromise, reject, timer })
      try {
        writePipeJson(conn.socket, { op, id, ...params })
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }
}
