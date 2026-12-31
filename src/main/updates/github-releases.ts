import { tMain } from '../i18n'
import type { UpdatePreferences, UpdateSnapshot } from '../../shared/updates'
import { preferences } from './manager'

export const GITHUB_RELEASES_REPO = 'HJ-uncle/aether'
export const GITHUB_RELEASES_LATEST_URL = `https://github.com/${GITHUB_RELEASES_REPO}/releases/latest`

const RELEASE_TAG_PATH = new RegExp(
  `^/${GITHUB_RELEASES_REPO}/releases/tag/(v?((?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:-[0-9A-Za-z.-]+)?))$`,
  'i'
)
const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export interface ParsedReleaseTarget {
  tag: string
  version: string
  releaseUrl: string
}

export type GithubReleaseCheckResult =
  | { kind: 'available'; version: string; releaseUrl: string }
  | { kind: 'up-to-date'; version: string }
  | { kind: 'error'; message: string }

function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '')
}

function parseVersion(raw: string): { core: [number, number, number]; prerelease: string[] } | null {
  const match = VERSION_PATTERN.exec(normalizeVersion(raw))
  if (!match) return null
  const core = [Number(match[1]), Number(match[2]), Number(match[3])] as [number, number, number]
  if (!core.every(Number.isSafeInteger)) return null
  const prerelease = match[4] ? match[4].split('.') : []
  return { core, prerelease }
}

/** Compare semver values (release > prerelease). Invalid inputs never trigger an update prompt. */
export function isNewerReleaseVersion(candidate: string, current: string): boolean {
  const next = parseVersion(candidate)
  const base = parseVersion(current)
  if (!next || !base) return false
  for (let i = 0; i < 3; i++) {
    if (next.core[i] !== base.core[i]) return next.core[i] > base.core[i]
  }
  if (!next.prerelease.length && !base.prerelease.length) return false
  if (!next.prerelease.length) return true
  if (!base.prerelease.length) return false
  const len = Math.max(next.prerelease.length, base.prerelease.length)
  for (let i = 0; i < len; i++) {
    const a = next.prerelease[i]
    const b = base.prerelease[i]
    if (a === undefined) return false
    if (b === undefined) return true
    if (a === b) continue
    const aNum = /^\d+$/.test(a)
    const bNum = /^\d+$/.test(b)
    if (aNum && bNum) return Number(a) > Number(b)
    if (aNum !== bNum) return bNum
    return a > b
  }
  return false
}

/** Strictly allowlist GitHub release tag URLs for this repository to avoid arbitrary redirects. */
export function parseReleaseTagLocation(location: string): ParsedReleaseTarget | null {
  try {
    const url = new URL(location, GITHUB_RELEASES_LATEST_URL)
    if (
      url.protocol !== 'https:' ||
      url.hostname.toLowerCase() !== 'github.com' ||
      url.port ||
      url.username ||
      url.password
    ) {
      return null
    }
    const match = RELEASE_TAG_PATH.exec(url.pathname)
    if (!match) return null
    const tag = match[1]
    const version = match[2]
    if (!parseVersion(version)) return null
    return {
      tag,
      version,
      releaseUrl: `https://github.com/${GITHUB_RELEASES_REPO}/releases/tag/${tag}`
    }
  } catch {
    return null
  }
}

export function validateGithubReleaseUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string' || !url.trim()) return null
  return parseReleaseTagLocation(url)?.releaseUrl ?? null
}

/**
 * Probe the latest published release via the web redirect instead of api.github.com
 * so shared egress IPs never trip the 60/hour unauthenticated REST API quota.
 */
export async function checkGithubLatestRelease(
  currentVersion: string,
  options: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {}
): Promise<GithubReleaseCheckResult> {
  const fetchFn = options.fetchImpl ?? fetch
  const timeout = AbortSignal.timeout(15_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetchFn(GITHUB_RELEASES_LATEST_URL, {
      method: 'HEAD',
      redirect: 'manual',
      headers: { 'User-Agent': 'aether-desktop-updater' },
      signal
    })
  } catch {
    return { kind: 'error', message: tMain('updGh.checkFailed') }
  }
  if (REDIRECT_STATUSES.has(response.status)) {
    const location = response.headers.get('location')
    const parsed = location ? parseReleaseTagLocation(location) : null
    if (!parsed) {
      return { kind: 'error', message: tMain('updGh.badLatestUrl') }
    }
    if (isNewerReleaseVersion(parsed.version, currentVersion)) {
      return { kind: 'available', version: parsed.version, releaseUrl: parsed.releaseUrl }
    }
    return { kind: 'up-to-date', version: parsed.version }
  }
  if (response.status === 404) {
    return { kind: 'error', message: tMain('updGh.noPublicRelease') }
  }
  if (response.status === 403 || response.status === 429) {
    return { kind: 'error', message: tMain('updGh.rateLimited') }
  }
  return { kind: 'error', message: tMain('updGh.httpFail', { status: response.status }) }
}

export interface GithubReleaseTrackerDeps {
  publish: (state: UpdateSnapshot) => void
  save: (value: UpdatePreferences) => void
  fetchImpl?: typeof fetch
  now?: () => number
}

export class GithubReleaseTracker {
  private state: UpdateSnapshot
  private inflight?: Promise<UpdateSnapshot>
  private readonly now: () => number

  constructor(
    currentVersion: string,
    initialPrefs: UpdatePreferences,
    private readonly deps: GithubReleaseTrackerDeps
  ) {
    this.now = deps.now ?? Date.now
    this.state = {
      revision: 0,
      currentVersion,
      targetVersion: null,
      phase: 'idle',
      receivedBytes: 0,
      totalBytes: null,
      error: null,
      preferences: initialPrefs,
      mode: 'github-releases',
      releaseUrl: null,
      checkedAt: null
    }
  }

  snapshot(): UpdateSnapshot {
    return this.state
  }

  private update(patch: Partial<UpdateSnapshot>): UpdateSnapshot {
    this.state = { ...this.state, ...patch, revision: this.state.revision + 1 }
    this.deps.publish(this.state)
    return this.state
  }

  configure(patch: unknown): UpdateSnapshot {
    const next = preferences(this.state.preferences, patch)
    this.deps.save(next)
    return this.update({ preferences: next })
  }

  async check(automatic = false): Promise<UpdateSnapshot> {
    if (automatic && !this.state.preferences.autoCheck) return this.state
    if (this.inflight) return this.inflight
    const prior = this.state
    if (!automatic) {
      this.update({ phase: 'checking', error: null })
    }
    const task = (async () => {
      try {
        const result = await checkGithubLatestRelease(this.state.currentVersion, {
          fetchImpl: this.deps.fetchImpl
        })
        if (result.kind === 'available') {
          return this.update({
            phase: 'available',
            targetVersion: result.version,
            releaseUrl: result.releaseUrl,
            checkedAt: this.now(),
            error: null
          })
        }
        if (result.kind === 'up-to-date') {
          return this.update({
            phase: 'idle',
            targetVersion: null,
            releaseUrl: null,
            checkedAt: this.now(),
            error: null
          })
        }
        // Keep background checks silent (e.g. while offline or before the repository becomes public).
        if (automatic) return prior.phase === 'available' ? this.state : prior
        return this.update({
          phase: 'failed',
          targetVersion: null,
          releaseUrl: null,
          error: result.message
        })
      } finally {
        this.inflight = undefined
      }
    })()
    this.inflight = task
    return task
  }

  releaseDownloadUrl(): string | null {
    if (this.state.phase !== 'available') return null
    return validateGithubReleaseUrl(this.state.releaseUrl)
  }
}
