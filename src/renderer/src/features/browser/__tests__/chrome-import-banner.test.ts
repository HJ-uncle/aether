import { describe, expect, it } from 'vitest'
import { extractSyncHost, shouldShowChromeImportBanner } from '../ChromeImportBanner'

describe('ChromeImportBanner visibility and host filtering', () => {
  it('extracts registrable host only for real external http(s) domains', () => {
    expect(extractSyncHost('https://github.com/org/repo')).toBe('github.com')
    expect(extractSyncHost('https://mail.google.com/mail/u/0/')).toBe('google.com')
    expect(extractSyncHost('http://example.org/login')).toBe('example.org')
  })

  it('returns empty host for local preview, blank pages, localhost, LAN hosts, and IP addresses', () => {
    const nonExternalUrls = [
      undefined,
      '',
      'about:blank',
      'aether-preview://a0db3fff20ba20073a99bfbd200000000000000000000000/plugin-ai-create.html',
      'aether-local://a0db3fff20ba20073a99bfbd200000000000000000000000/index.html',
      'file:///D:/dev/aether/plugin-ai-create.html',
      'http://localhost:5173/',
      'http://localhost./',
      'http://app.localhost:3000/dashboard',
      'http://devbox.local:8080/',
      'http://api.internal/health',
      'http://intranet/portal',
      'http://127.0.0.1:62661/a0db3fff/plugin-ai-create.html',
      'http://192.168.1.25:3000/',
      'http://[::1]:5173/'
    ]
    for (const url of nonExternalUrls) {
      expect(extractSyncHost(url), `url=${String(url)}`).toBe('')
    }
  })

  it('shows the banner only when loaded, supported, not dismissed, and viewing an external domain', () => {
    expect(
      shouldShowChromeImportBanner({
        loaded: true,
        dismissed: false,
        supported: true,
        currentUrl: 'https://github.com/settings'
      })
    ).toBe(true)

    expect(
      shouldShowChromeImportBanner({
        loaded: true,
        dismissed: false,
        supported: true,
        currentUrl: 'aether-preview://a0db3fff20ba20073a99bfbd200000000000000000000000/plugin-ai-create.html'
      })
    ).toBe(false)

    expect(
      shouldShowChromeImportBanner({
        loaded: true,
        dismissed: false,
        supported: true,
        currentUrl: 'http://127.0.0.1:5173/'
      })
    ).toBe(false)

    expect(
      shouldShowChromeImportBanner({
        loaded: true,
        dismissed: false,
        supported: true,
        currentUrl: 'about:blank'
      })
    ).toBe(false)

    expect(
      shouldShowChromeImportBanner({
        loaded: true,
        dismissed: true,
        supported: true,
        currentUrl: 'https://github.com/settings'
      })
    ).toBe(false)

    expect(
      shouldShowChromeImportBanner({
        loaded: false,
        dismissed: false,
        supported: true,
        currentUrl: 'https://github.com/settings'
      })
    ).toBe(false)
  })
})
