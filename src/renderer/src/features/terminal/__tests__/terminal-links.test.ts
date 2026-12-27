import { describe, expect, it } from 'vitest'
import {
  detectTerminalLinks,
  isLinkActivationModifierPressed,
  isSameLocalPath,
  resolveTerminalFilePath,
  trimUrlCandidate
} from '../terminal-links'

describe('terminal link detection & path resolution', () => {
  it('detects HTTP(S) URLs including localhost dev servers and trims trailing punctuation', () => {
    const line = '  ➜  Local:   http://localhost:5173/dashboard?tab=git, docs: (https://example.com/a_(b)).'
    const links = detectTerminalLinks(line)
    expect(links).toEqual([
      expect.objectContaining({ kind: 'url', url: 'http://localhost:5173/dashboard?tab=git' }),
      expect.objectContaining({ kind: 'url', url: 'https://example.com/a_(b)' })
    ])
    expect(trimUrlCandidate('https://example.com/path).')).toBe('https://example.com/path')
  })

  it('detects Windows, POSIX, relative and file:// paths with :line:col and (line,col)', () => {
    const tsErr = 'src/renderer/src/features/terminal/terminal-store.ts(489,4): error TS7030'
    expect(detectTerminalLinks(tsErr)).toEqual([
      expect.objectContaining({
        kind: 'file',
        path: 'src/renderer/src/features/terminal/terminal-store.ts',
        line: 489,
        column: 4
      })
    ])

    const stack = '    at run (D:\\dev\\aether\\src\\main\\ipc.ts:1353:12)'
    expect(detectTerminalLinks(stack)).toEqual([
      expect.objectContaining({
        kind: 'file',
        path: 'D:\\dev\\aether\\src\\main\\ipc.ts',
        line: 1353,
        column: 12
      })
    ])

    const posix = 'FAIL /Users/dev/project/src/app.test.ts:42'
    expect(detectTerminalLinks(posix)).toEqual([
      expect.objectContaining({
        kind: 'file',
        path: '/Users/dev/project/src/app.test.ts',
        line: 42,
        column: undefined
      })
    ])

    const fileUri = 'see file:///D:/dev/aether/package.json:10 for details'
    expect(detectTerminalLinks(fileUri)).toEqual([
      expect.objectContaining({
        kind: 'file',
        path: 'D:/dev/aether/package.json',
        line: 10
      })
    ])
  })

  it('avoids false positives on versions, dates, fractions and console.log', () => {
    const noise = 'RUN v5.1.2 on 2026/12/28 passed 10/10 console.log ok'
    expect(detectTerminalLinks(noise)).toEqual([])
  })

  it('resolves relative paths against terminal cwd and normalizes dot segments', () => {
    expect(resolveTerminalFilePath('./src/app.ts', 'D:\\dev\\aether\\engine')).toBe(
      'D:\\dev\\aether\\engine\\src\\app.ts'
    )
    expect(resolveTerminalFilePath('../package.json', 'D:\\dev\\aether\\engine')).toBe(
      'D:\\dev\\aether\\package.json'
    )
    expect(resolveTerminalFilePath('src/index.ts', '/repo/app')).toBe('/repo/app/src/index.ts')
    expect(resolveTerminalFilePath('/abs/file.ts', '/repo/app')).toBe('/abs/file.ts')
    expect(isSameLocalPath('D:\\dev\\aether-code', 'd:/dev/aether-code/')).toBe(true)
    expect(isSameLocalPath('D:\\dev\\aether-code', 'D:\\dev\\aether')).toBe(false)
  })

  it('enforces Ctrl on Windows/Linux and Cmd on macOS for link activation', () => {
    expect(isLinkActivationModifierPressed({ ctrlKey: true, metaKey: false, altKey: false }, false)).toBe(true)
    expect(isLinkActivationModifierPressed({ ctrlKey: false, metaKey: false, altKey: false }, false)).toBe(false)
    expect(isLinkActivationModifierPressed({ ctrlKey: false, metaKey: true, altKey: false }, false)).toBe(false)
    expect(isLinkActivationModifierPressed({ ctrlKey: false, metaKey: true, altKey: false }, true)).toBe(true)
    expect(isLinkActivationModifierPressed({ ctrlKey: true, metaKey: false, altKey: false }, true)).toBe(false)
    expect(isLinkActivationModifierPressed({ ctrlKey: true, metaKey: false, altKey: true }, false)).toBe(false)
  })
})
