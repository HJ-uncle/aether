import { describe, expect, it, vi } from 'vitest'
import { hasAvailableAppUpdate, type UpdateSnapshot } from '../../shared/updates'
import {
  GITHUB_RELEASES_LATEST_URL,
  GithubReleaseTracker,
  checkGithubLatestRelease,
  isNewerReleaseVersion,
  parseReleaseTagLocation,
  validateGithubReleaseUrl
} from '../updates/github-releases'
import { defaults } from '../updates/manager'

function redirectResponse(location: string | null, status = 302): Response {
  const headers = new Headers()
  if (location !== null) headers.set('location', location)
  return new Response(null, { status, headers })
}

describe('parseReleaseTagLocation', () => {
  it('accepts valid HTTPS release tag URLs for this repository', () => {
    expect(parseReleaseTagLocation('https://github.com/HJ-uncle/aether/releases/tag/v1.2.13')).toEqual({
      tag: 'v1.2.13',
      version: '1.2.13',
      releaseUrl: 'https://github.com/HJ-uncle/aether/releases/tag/v1.2.13'
    })
    expect(parseReleaseTagLocation('https://github.com/HJ-uncle/aether/releases/tag/1.3.0?ref=drop#top')).toEqual({
      tag: '1.3.0',
      version: '1.3.0',
      releaseUrl: 'https://github.com/HJ-uncle/aether/releases/tag/1.3.0'
    })
    expect(parseReleaseTagLocation('/HJ-uncle/aether/releases/tag/v1.2.14-beta.1')?.version).toBe('1.2.14-beta.1')
  })

  it('rejects arbitrary hosts, non-HTTPS, credentials and unexpected paths', () => {
    expect(parseReleaseTagLocation('http://github.com/HJ-uncle/aether/releases/tag/v1.2.13')).toBeNull()
    expect(parseReleaseTagLocation('https://evil.example/HJ-uncle/aether/releases/tag/v1.2.13')).toBeNull()
    expect(parseReleaseTagLocation('https://user:pass@github.com/HJ-uncle/aether/releases/tag/v1.2.13')).toBeNull()
    expect(parseReleaseTagLocation('https://github.com/other/aether/releases/tag/v1.2.13')).toBeNull()
    expect(parseReleaseTagLocation('https://github.com/HJ-uncle/aether/releases')).toBeNull()
    expect(parseReleaseTagLocation('https://github.com/HJ-uncle/aether/releases/tag/latest')).toBeNull()
    expect(validateGithubReleaseUrl('https://evil.example/drop.exe')).toBeNull()
  })
})

describe('isNewerReleaseVersion', () => {
  it('orders semver core and prerelease parts accurately', () => {
    expect(isNewerReleaseVersion('1.2.13', '1.2.12')).toBe(true)
    expect(isNewerReleaseVersion('v1.3.0', '1.2.99')).toBe(true)
    expect(isNewerReleaseVersion('2.0.0', '1.9.9')).toBe(true)
    expect(isNewerReleaseVersion('1.2.12', '1.2.12')).toBe(false)
    expect(isNewerReleaseVersion('1.2.11', '1.2.12')).toBe(false)
    expect(isNewerReleaseVersion('1.2.13', '1.2.13-beta.1')).toBe(true)
    expect(isNewerReleaseVersion('1.2.13-beta.1', '1.2.13')).toBe(false)
    expect(isNewerReleaseVersion('1.2.13-beta.2', '1.2.13-beta.1')).toBe(true)
    expect(isNewerReleaseVersion('invalid', '1.2.12')).toBe(false)
  })
})

describe('checkGithubLatestRelease', () => {
  it('uses HEAD with manual redirects and detects newer releases', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      redirectResponse('https://github.com/HJ-uncle/aether/releases/tag/v1.2.13')
    )
    const result = await checkGithubLatestRelease('1.2.12', { fetchImpl })
    expect(fetchImpl).toHaveBeenCalledWith(
      GITHUB_RELEASES_LATEST_URL,
      expect.objectContaining({ method: 'HEAD', redirect: 'manual' })
    )
    expect(result).toEqual({
      kind: 'available',
      version: '1.2.13',
      releaseUrl: 'https://github.com/HJ-uncle/aether/releases/tag/v1.2.13'
    })
  })

  it('reports up-to-date when remote release matches or lags behind current version', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      redirectResponse('https://github.com/HJ-uncle/aether/releases/tag/v1.2.11')
    )
    expect(await checkGithubLatestRelease('1.2.12', { fetchImpl })).toEqual({
      kind: 'up-to-date',
      version: '1.2.11'
    })
  })

  it('maps 404, rate limits, invalid redirects and network errors cleanly', async () => {
    expect(
      await checkGithubLatestRelease('1.2.12', { fetchImpl: vi.fn(async () => new Response(null, { status: 404 })) })
    ).toEqual({ kind: 'error', message: expect.stringContaining('尚未公开') })
    expect(
      await checkGithubLatestRelease('1.2.12', { fetchImpl: vi.fn(async () => new Response(null, { status: 429 })) })
    ).toEqual({ kind: 'error', message: expect.stringContaining('过于频繁') })
    expect(
      await checkGithubLatestRelease('1.2.12', {
        fetchImpl: vi.fn(async () => redirectResponse('https://evil.example/HJ-uncle/aether/releases/tag/v9.9.9'))
      })
    ).toEqual({ kind: 'error', message: expect.stringContaining('无法解析') })
    expect(
      await checkGithubLatestRelease('1.2.12', {
        fetchImpl: vi.fn(async () => {
          throw new Error('offline')
        })
      })
    ).toEqual({ kind: 'error', message: expect.stringContaining('网络') })
  })
})

describe('GithubReleaseTracker & hasAvailableAppUpdate', () => {
  it('keeps automatic checks silent on errors and respects autoCheck preference', async () => {
    const published: UpdateSnapshot[] = []
    const saved: Array<typeof defaults> = []
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 404 }))
    const tracker = new GithubReleaseTracker('1.2.12', { ...defaults, autoCheck: true }, {
      publish: state => published.push(state),
      save: prefs => saved.push(prefs),
      fetchImpl,
      now: () => 1700000000000
    })

    const autoFail = await tracker.check(true)
    expect(autoFail.phase).toBe('idle')
    expect(published).toHaveLength(0)

    const manualFail = await tracker.check(false)
    expect(manualFail.phase).toBe('failed')
    expect(manualFail.error).toContain('尚未公开')

    tracker.configure({ autoCheck: false })
    expect(saved.at(-1)?.autoCheck).toBe(false)
    fetchImpl.mockClear()
    await tracker.check(true)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('publishes available update state, deduplicates concurrent checks and gates download URLs', async () => {
    const published: UpdateSnapshot[] = []
    let releaseResponse!: (response: Response) => void
    const fetchImpl = vi.fn<typeof fetch>(
      () => new Promise<Response>(resolve => { releaseResponse = resolve })
    )
    const tracker = new GithubReleaseTracker('1.2.12', { ...defaults, autoCheck: true }, {
      publish: state => published.push(state),
      save: () => undefined,
      fetchImpl,
      now: () => 1700000000001
    })

    const first = tracker.check(false)
    const second = tracker.check(false)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    releaseResponse(redirectResponse('https://github.com/HJ-uncle/aether/releases/tag/v1.2.13'))
    const [a, b] = await Promise.all([first, second])
    expect(a).toBe(b)
    expect(a).toMatchObject({
      mode: 'github-releases',
      phase: 'available',
      targetVersion: '1.2.13',
      releaseUrl: 'https://github.com/HJ-uncle/aether/releases/tag/v1.2.13',
      checkedAt: 1700000000001
    })
    expect(hasAvailableAppUpdate(a)).toBe(true)
    expect(tracker.releaseDownloadUrl()).toBe('https://github.com/HJ-uncle/aether/releases/tag/v1.2.13')
    expect(published.map(s => s.revision)).toEqual([1, 2])
  })
})
