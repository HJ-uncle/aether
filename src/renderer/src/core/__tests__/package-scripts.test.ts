import { describe, expect, it } from 'vitest'
import {
  buildPackageScriptHoverMarkdown,
  detectPackageManagerFromFilenames,
  detectPackageManagerFromPackageJson,
  findPackageScriptAtPosition,
  formatPackageScriptCommand,
  isPackageJsonPath,
  parsePackageJsonScripts
} from '../../features/workspace/package-scripts'
import { isTerminalPromptIdle } from '../../features/terminal/terminal-store'

describe('package.json script Hover parser & command builder', () => {
  it('matches package.json paths across separators and casing', () => {
    expect(isPackageJsonPath('D:\\dev\\aether\\package.json')).toBe(true)
    expect(isPackageJsonPath('/repo/engine/package.json')).toBe(true)
    expect(isPackageJsonPath('/repo/PACKAGE.JSON')).toBe(true)
    expect(isPackageJsonPath('/repo/package-lock.json')).toBe(false)
    expect(isPackageJsonPath('/repo/my-package.json')).toBe(false)
  })

  it('parses only top-level scripts with accurate 1-based ranges on CRLF and nested objects', () => {
    const json = [
      '{',
      '  "name": "demo",',
      '  "config": {',
      '    "scripts": { "nested": "echo should-ignore" }',
      '  },',
      '  "scripts": {',
      '    "docs:check": "node scripts/check.mjs --flag \\"ok\\"",',
      '    "test:e2e": "playwright test"',
      '  }',
      '}'
    ].join('\r\n')

    const entries = parsePackageJsonScripts(json)
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({
      name: 'docs:check',
      command: 'node scripts/check.mjs --flag "ok"',
      keyRange: { startLineNumber: 7, startColumn: 5, endLineNumber: 7, endColumn: 17 }
    })
    expect(entries[1]).toMatchObject({
      name: 'test:e2e',
      command: 'playwright test',
      entryRange: { startLineNumber: 8 }
    })

    // Hovering on script name or command value both resolve the script entry.
    expect(findPackageScriptAtPosition(json, 7, 10)?.name).toBe('docs:check')
    expect(findPackageScriptAtPosition(json, 7, 30)?.name).toBe('docs:check')
    // Nested "scripts" is not treated as runnable npm scripts.
    expect(findPackageScriptAtPosition(json, 4, 20)).toBeNull()
  })

  it('detects package managers from packageManager field and lockfiles', () => {
    expect(detectPackageManagerFromPackageJson('{"packageManager":"pnpm@9.12.0"}')).toBe('pnpm')
    expect(detectPackageManagerFromPackageJson('{"packageManager":"yarn@4.5.0"}')).toBe('yarn')
    expect(detectPackageManagerFromPackageJson('{"packageManager":"bun@1.1.0"}')).toBe('bun')
    expect(detectPackageManagerFromPackageJson('{invalid')).toBeNull()

    expect(detectPackageManagerFromFilenames(['README.md', 'pnpm-lock.yaml'])).toBe('pnpm')
    expect(detectPackageManagerFromFilenames(['yarn.lock', 'package.json'])).toBe('yarn')
    expect(detectPackageManagerFromFilenames(['bun.lock'])).toBe('bun')
    expect(detectPackageManagerFromFilenames(['package-lock.json'])).toBe('npm')
    expect(detectPackageManagerFromFilenames(['README.md'])).toBeNull()
  })

  it('formats shell-safe commands and builds allowlisted trusted hover markdown', () => {
    expect(formatPackageScriptCommand('npm', 'docs:check')).toBe('npm run docs:check')
    expect(formatPackageScriptCommand('pnpm', 'build:web')).toBe('pnpm run build:web')
    expect(formatPackageScriptCommand('yarn', 'my script')).toBe('yarn run "my script"')
    expect(formatPackageScriptCommand('npm', 'bad\nrm -rf /')).toBeNull()

    const hover = buildPackageScriptHoverMarkdown(
      {
        name: 'docs:check',
        command: 'node scripts/check.mjs',
        keyRange: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 12 },
        valueRange: { startLineNumber: 1, startColumn: 15, endLineNumber: 1, endColumn: 38 },
        entryRange: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 38 }
      },
      'aether.work.runPackageScript.test1'
    )
    expect(hover.value).toContain('[运行脚本](command:aether.work.runPackageScript.test1?')
    expect(hover.value).not.toContain('node scripts/check.mjs')
    expect(hover.isTrusted).toEqual({ enabledCommands: ['aether.work.runPackageScript.test1'] })
  })
})

describe('terminal prompt idle detection for script tab reuse', () => {
  it('recognizes idle shell prompts across Windows PowerShell, cmd, bash and zsh', () => {
    expect(isTerminalPromptIdle('PS D:\\dev\\aether> ', false, 500)).toBe(true)
    expect(isTerminalPromptIdle('D:\\dev\\aether>', false, 500)).toBe(true)
    expect(isTerminalPromptIdle('user@host:~/repo$ ', false, 500)).toBe(true)
    expect(isTerminalPromptIdle('repo ❯ ', false, 500)).toBe(true)
  })

  it('rejects busy dev servers, alternate screens, fresh output and continuation prompts', () => {
    expect(isTerminalPromptIdle('  ➜  Local:   http://localhost:5173/', false, 5000)).toBe(false)
    expect(isTerminalPromptIdle('PS D:\\dev\\aether> ', true, 5000)).toBe(false)
    expect(isTerminalPromptIdle('PS D:\\dev\\aether> ', false, 50)).toBe(false)
    expect(isTerminalPromptIdle('>>', false, 500)).toBe(false)
    expect(isTerminalPromptIdle('   ', false, 500)).toBe(false)
  })
})
