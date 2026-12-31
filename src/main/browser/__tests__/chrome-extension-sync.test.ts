/** Unit & live native-host pipe tests for Scheme B Chrome extension cookie sync. No real Chrome data or HKCU is touched. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CookiesSetDetails } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applySyncedCookiesToSession,
  CHROME_COOKIE_SYNC_EXTENSION_ID,
  CHROME_COOKIE_SYNC_HOST_NAME,
  ChromeExtensionCookieSync,
  inspectChromiumExtensionInstall,
  matchesDomainAllowlist,
  normalizeDomainAllowlist,
  toElectronCookieDetails
} from '../chrome-extension-sync'

const tempDirs: string[] = []
const activeSyncs: ChromeExtensionCookieSync[] = []
const activeChildren: ChildProcessWithoutNullStreams[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function encodeNativeFrame(payload: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32LE(body.length, 0)
  return Buffer.concat([header, body])
}

class NativeFrameReader {
  private buffer = Buffer.alloc(0)
  private readonly queue: Record<string, unknown>[] = []
  private waiter: ((msg: Record<string, unknown>) => void) | null = null

  constructor(stream: NodeJS.ReadableStream) {
    stream.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      while (this.buffer.length >= 4) {
        const len = this.buffer.readUInt32LE(0)
        if (this.buffer.length < 4 + len) return
        const body = this.buffer.subarray(4, 4 + len).toString('utf8')
        this.buffer = this.buffer.subarray(4 + len)
        const parsed = JSON.parse(body) as Record<string, unknown>
        if (this.waiter) {
          const resolve = this.waiter
          this.waiter = null
          resolve(parsed)
        } else {
          this.queue.push(parsed)
        }
      }
    })
  }

  async next(timeoutMs = 5000): Promise<Record<string, unknown>> {
    if (this.queue.length > 0) return this.queue.shift()!
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null
        reject(new Error('Timed out waiting for native messaging frame'))
      }, timeoutMs)
      this.waiter = (msg) => {
        clearTimeout(timer)
        resolve(msg)
      }
    })
  }
}

afterEach(() => {
  while (activeChildren.length > 0) {
    const child = activeChildren.pop()!
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }
  while (activeSyncs.length > 0) {
    const sync = activeSyncs.pop()!
    try {
      sync.dispose()
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

describe('chrome-extension-sync pure cookie mapping & filtering', () => {
  it('preserves host-only semantics for __Host- cookies and maps domain cookies cleanly', () => {
    const allowlist = normalizeDomainAllowlist(['.GitHub.com', 'openai.com'])
    expect(matchesDomainAllowlist('.github.com', allowlist)).toBe(true)
    expect(matchesDomainAllowlist('api.github.com', allowlist)).toBe(true)
    expect(matchesDomainAllowlist('evilgithub.com', allowlist)).toBe(false)

    const hostOnly = toElectronCookieDetails({
      domain: 'github.com',
      hostOnly: true,
      name: '__Host-user_session_same_site',
      value: 'tok_123',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'lax'
    })
    expect(hostOnly.url).toBe('https://github.com/')
    expect(hostOnly.domain).toBeUndefined()
    expect(hostOnly.secure).toBe(true)
    expect(hostOnly.httpOnly).toBe(true)

    const domainCookie = toElectronCookieDetails({
      domain: '.github.com',
      hostOnly: false,
      name: 'logged_in',
      value: 'yes',
      path: '/',
      secure: true,
      httpOnly: true,
      expirationDate: 2_000_000_000,
      sameSite: 'lax'
    })
    expect(domainCookie.url).toBe('https://github.com/')
    expect(domainCookie.domain).toBe('.github.com')
    expect(domainCookie.expirationDate).toBe(2_000_000_000)
  })

  it('filters domains and expired cookies before calling session.cookies.set', async () => {
    const written: CookiesSetDetails[] = []
    const mockSession = {
      cookies: {
        set: vi.fn(async (details: CookiesSetDetails) => {
          written.push(details)
        })
      }
    }

    const res = await applySyncedCookiesToSession(
      mockSession,
      [
        { domain: 'github.com', hostOnly: true, name: '__Host-sid', value: 'ok', secure: true, httpOnly: true, expirationDate: 1800000000 },
        { domain: '.github.com', hostOnly: false, name: 'old', value: 'x', expirationDate: 1000 },
        { domain: '.other.org', hostOnly: false, name: 'skip', value: 'y', expirationDate: 1800000000 }
      ],
      { domains: ['github.com'], nowSeconds: () => 1700000000 }
    )

    expect(res).toMatchObject({
      status: 'success',
      discovered: 3,
      imported: 1,
      skippedExpired: 1,
      skippedFiltered: 1,
      failed: 0,
      domainsImported: 1
    })
    expect(written).toHaveLength(1)
    expect(written[0].name).toBe('__Host-sid')
    expect(written[0].domain).toBeUndefined()
  })
})

describe('ChromeExtensionCookieSync bridge & native host end-to-end', () => {
  it('writes Native Messaging manifest with pinned extension ID via HKCU registry abstraction', () => {
    const stateDir = makeTempDir('aether-sync-reg-')
    const registry = new Map<string, string>()
    const hostExe = join(process.cwd(), 'resources', 'chrome-cookie-host.exe')
    expect(existsSync(hostExe)).toBe(true)

    const sync = new ChromeExtensionCookieSync({
      platform: 'win32',
      stateDir,
      hostExecutablePath: hostExe,
      autoRegister: false,
      registryWriter: (key, val) => {
        registry.set(key, val)
      },
      registryReader: (key) => registry.get(key) ?? null
    })
    activeSyncs.push(sync)

    expect(sync.getStatus().hostRegistered).toBe(false)
    const after = sync.registerNativeHost()
    expect(after.hostRegistered).toBe(true)
    expect(after.extensionId).toBe(CHROME_COOKIE_SYNC_EXTENSION_ID)

    const manifest = JSON.parse(readFileSync(after.manifestPath!, 'utf8')) as {
      name: string
      path: string
      type: string
      allowed_origins: string[]
    }
    expect(manifest.name).toBe(CHROME_COOKIE_SYNC_HOST_NAME)
    expect(manifest.path).toBe(hostExe)
    expect(manifest.type).toBe('stdio')
    expect(manifest.allowed_origins).toEqual([`chrome-extension://${CHROME_COOKIE_SYNC_EXTENSION_ID}/`])
  })

  it('restores runtime.json when another Aether build removed it while the pipe stays alive', async () => {
    if (process.platform !== 'win32') return
    const stateDir = makeTempDir('aether-sync-runtime-')
    const sync = new ChromeExtensionCookieSync({ platform: 'win32', stateDir, autoRegister: false })
    activeSyncs.push(sync)
    await sync.ensureStarted()
    const runtimePath = sync.getRuntimeFilePath()
    const original = readFileSync(runtimePath, 'utf8')

    rmSync(runtimePath)
    writeFileSync(runtimePath, JSON.stringify({ pipeName: 'other-instance', token: 'stale', parentPid: 1, version: 1 }))
    await sync.ensureStarted()

    expect(readFileSync(runtimePath, 'utf8')).toBe(original)
    expect(sync.getStatus().extensionConnected).toBe(false)
  })

  it('completes real stdio <-> Named Pipe Pull & Push cookie sync through compiled chrome-cookie-host.exe', async () => {
    if (process.platform !== 'win32') return
    const hostExe = join(process.cwd(), 'resources', 'chrome-cookie-host.exe')
    expect(existsSync(hostExe)).toBe(true)

    const stateDir = makeTempDir('aether-sync-live-')
    const written: CookiesSetDetails[] = []
    const mockSession = {
      cookies: {
        set: vi.fn(async (details: CookiesSetDetails) => {
          written.push(details)
        })
      }
    }

    const sync = new ChromeExtensionCookieSync({
      platform: 'win32',
      stateDir,
      hostExecutablePath: hostExe,
      autoRegister: false,
      getTargetSession: () => mockSession
    })
    activeSyncs.push(sync)
    await sync.ensureStarted()

    const runtime = JSON.parse(readFileSync(sync.getRuntimeFilePath(), 'utf8')) as {
      pipeName: string
      token: string
      parentPid: number
    }

    // 1) Rogue client with invalid token must be rejected
    await new Promise<void>((resolve) => {
      const rogue = net.connect(`\\\\.\\pipe\\${runtime.pipeName}`, () => {
        rogue.write(encodeNativeFrame({ op: 'host_hello', version: 1, token: 'wrong-token' }))
      })
      rogue.once('close', () => resolve())
      rogue.once('error', () => resolve())
    })
    expect(sync.isExtensionConnected()).toBe(false)

    // 2) Spawn real compiled chrome-cookie-host.exe pointing at temp runtime.json
    const child = spawn(hostExe, [], {
      env: { ...process.env, AETHER_COOKIE_SYNC_RUNTIME_FILE: sync.getRuntimeFilePath() },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    activeChildren.push(child)
    const stdoutReader = new NativeFrameReader(child.stdout)

    // Extension hello -> host_welcome
    child.stdin.write(encodeNativeFrame({ op: 'ext_hello', version: 1, extensionVersion: '1.0.0' }))
    const welcome = await stdoutReader.next()
    expect(welcome).toMatchObject({ op: 'host_welcome', version: 1 })
    expect(sync.isExtensionConnected()).toBe(true)
    expect(sync.getStatus().extensionVersion).toBe('1.0.0')

    // 3) Pull flow: Aether requests github.com cookies -> extension replies
    const pullPromise = sync.syncCookies(mockSession, { domains: ['github.com'] })
    const getReq = await stdoutReader.next()
    expect(getReq.op).toBe('get_cookies')
    expect(getReq.domains).toEqual(['github.com'])

    child.stdin.write(
      encodeNativeFrame({
        op: 'res',
        id: getReq.id,
        ok: true,
        discovered: 2,
        skippedExpired: 0,
        skippedFiltered: 0,
        cookies: [
          {
            domain: 'github.com',
            hostOnly: true,
            name: '__Host-user_session_same_site',
            value: 'gh_live_token',
            path: '/',
            secure: true,
            httpOnly: true,
            expirationDate: Math.floor(Date.now() / 1000) + 3600,
            sameSite: 'lax'
          },
          {
            domain: '.github.com',
            hostOnly: false,
            name: 'logged_in',
            value: 'yes',
            path: '/',
            secure: true,
            httpOnly: true,
            expirationDate: Math.floor(Date.now() / 1000) + 3600,
            sameSite: 'lax'
          }
        ]
      })
    )

    const pullResult = await pullPromise
    expect(pullResult).toMatchObject({
      status: 'success',
      discovered: 2,
      imported: 2,
      failed: 0,
      domainsImported: 1
    })
    expect(written).toHaveLength(2)
    expect(written[0].domain).toBeUndefined()
    expect(written[1].domain).toBe('.github.com')

    // 4) Push flow: Extension popup pushes a site cookie -> Aether writes and acks
    child.stdin.write(
      encodeNativeFrame({
        op: 'push_cookies',
        id: 77,
        domains: ['openai.com'],
        cookies: [
          {
            domain: '.openai.com',
            hostOnly: false,
            name: 'session_flag',
            value: 'active',
            path: '/',
            secure: true,
            httpOnly: true,
            expirationDate: Math.floor(Date.now() / 1000) + 3600,
            sameSite: 'lax'
          }
        ]
      })
    )
    const ack = await stdoutReader.next()
    expect(ack).toMatchObject({ op: 'push_ack', id: 77, ok: true, imported: 1, domainsImported: 1 })
    expect(written).toHaveLength(3)

    // 5) Closing stdin exits host cleanly with code 0
    const exitCode = await new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code))
      child.stdin.end()
    })
    expect(exitCode).toBe(0)
  })
})

describe('Chrome Preferences & Secure Preferences extension diagnostics', () => {
  function setupProfile(
    userDataDir: string,
    profileName: string,
    prefsFile: 'Preferences' | 'Secure Preferences',
    extensionEntry?: Record<string, unknown>
  ): void {
    const profileDir = join(userDataDir, profileName)
    mkdirSync(profileDir, { recursive: true })
    const content = extensionEntry
      ? { extensions: { settings: { [CHROME_COOKIE_SYNC_EXTENSION_ID]: extensionEntry } } }
      : { extensions: { settings: {} } }
    writeFileSync(join(profileDir, prefsFile), JSON.stringify(content), 'utf8')
  }

  it('distinguishes not_installed, disabled (state=0 / disable_reasons), chrome_not_running, and sleeping', () => {
    const chromeUserData = makeTempDir('aether-chrome-userdata-')
    const unpackedExtDir = makeTempDir('aether-unpacked-ext-')
    const emptyEdgeUserData = makeTempDir('aether-edge-empty-')
    const stateDir = makeTempDir('aether-diag-state-')
    const hostExe = join(process.cwd(), 'resources', 'chrome-cookie-host.exe')

    // 1) Not installed
    setupProfile(chromeUserData, 'Default', 'Preferences')
    let running = true
    const sync = new ChromeExtensionCookieSync({
      platform: 'win32',
      stateDir,
      hostExecutablePath: hostExe,
      autoRegister: false,
      userDataDirs: { chrome: chromeUserData, msedge: emptyEdgeUserData },
      isBrowserRunning: () => running
    })
    activeSyncs.push(sync)

    expect(sync.getStatus()).toMatchObject({
      diagnosis: 'extension_not_installed',
      extensionInstalled: false,
      extensionEnabled: false,
      browserRunning: true
    })

    // 2) Installed unpacked in Secure Preferences, disabled via state=0
    setupProfile(chromeUserData, 'Default', 'Secure Preferences', {
      path: unpackedExtDir,
      state: 0
    })
    expect(sync.getStatus()).toMatchObject({
      diagnosis: 'extension_disabled',
      extensionInstalled: true,
      extensionEnabled: false,
      detectedBrowser: 'chrome',
      detectedProfile: 'Default'
    })

    // 3) Enabled in Secure Preferences, but disable_reasons bitmask is non-zero -> still disabled
    setupProfile(chromeUserData, 'Default', 'Secure Preferences', {
      path: unpackedExtDir,
      state: 1,
      disable_reasons: 1
    })
    expect(sync.getStatus().diagnosis).toBe('extension_disabled')

    // 4) Enabled in Secure Preferences + Chrome NOT running -> chrome_not_running
    setupProfile(chromeUserData, 'Default', 'Secure Preferences', {
      path: unpackedExtDir,
      state: 1
    })
    running = false
    expect(sync.getStatus()).toMatchObject({
      diagnosis: 'chrome_not_running',
      extensionInstalled: true,
      extensionEnabled: true,
      browserRunning: false,
      detectedBrowser: 'chrome'
    })

    // 5) Enabled + Chrome running, but pipe not yet connected -> extension_sleeping
    running = true
    expect(sync.getStatus()).toMatchObject({
      diagnosis: 'extension_sleeping',
      extensionInstalled: true,
      extensionEnabled: true,
      browserRunning: true
    })
  })

  it('respects Local State last_used profile and detects packed Extensions/<id> installs', () => {
    const chromeUserData = makeTempDir('aether-chrome-multi-')
    const emptyEdgeUserData = makeTempDir('aether-edge-multi-')
    setupProfile(chromeUserData, 'Default', 'Preferences')
    setupProfile(chromeUserData, 'Profile 2', 'Preferences', { state: 1 })
    mkdirSync(join(chromeUserData, 'Profile 2', 'Extensions', CHROME_COOKIE_SYNC_EXTENSION_ID, '1.0.0_0'), {
      recursive: true
    })
    writeFileSync(
      join(chromeUserData, 'Local State'),
      JSON.stringify({ profile: { last_used: 'Profile 2' } }),
      'utf8'
    )

    const result = inspectChromiumExtensionInstall({
      userDataDirs: { chrome: chromeUserData, msedge: emptyEdgeUserData }
    })
    expect(result).toEqual({
      installed: true,
      enabled: true,
      disabled: false,
      browser: 'chrome',
      profile: 'Profile 2'
    })
  })
})
