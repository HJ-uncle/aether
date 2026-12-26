import { describe, expect, it } from 'vitest'
import {
  isProjectTerminalWorkspace,
  matchesTerminalScope,
  sessionTerminalScopeKey,
  terminalScopeKey
} from '../terminal-store'

describe('terminal project scoping', () => {
  it('shares terminals across different sessions bound to the same normalized project path', () => {
    expect(isProjectTerminalWorkspace('D:\\dev\\aether')).toBe(true)
    expect(isProjectTerminalWorkspace('d:/dev/aether/')).toBe(true)

    const keyA = terminalScopeKey('local:default', 'session-a', 'D:\\dev\\aether')
    const keyB = terminalScopeKey('local:default', 'session-b', 'd:/dev/aether/')
    expect(keyA).toBe(keyB)

    const terminalFromA = {
      source: 'local:default',
      sessionId: 'session-a',
      cwd: 'D:\\dev\\aether',
      scopeKey: keyA,
      scopedToSession: true
    }

    expect(matchesTerminalScope(terminalFromA, 'local:default', 'session-b', 'd:/dev/aether/')).toBe(true)
    expect(matchesTerminalScope(terminalFromA, 'local:default', 'session-a', 'D:\\dev\\aether')).toBe(true)
  })

  it('isolates different projects and different engine sources', () => {
    const projectA = {
      source: 'local:default',
      sessionId: 'session-a',
      cwd: 'D:\\dev\\aether',
      scopedToSession: true
    }

    expect(matchesTerminalScope(projectA, 'local:default', 'session-b', 'D:\\dev\\other')).toBe(false)
    expect(matchesTerminalScope(projectA, 'remote:server-1', 'session-b', 'D:\\dev\\aether')).toBe(false)
    expect(matchesTerminalScope(projectA, 'local:default', undefined, 'D:\\dev\\aether')).toBe(false)
  })

  it('keeps scratch and unbound sessions isolated per session', () => {
    const scratchPath = 'C:\\Users\\demo\\AppData\\Roaming\\Aether\\engine\\state\\workspace\\default\\work-home-12345678-1234-1234-1234-1234567890ab'
    expect(isProjectTerminalWorkspace(scratchPath)).toBe(false)
    expect(isProjectTerminalWorkspace(undefined)).toBe(false)
    expect(isProjectTerminalWorkspace('')).toBe(false)

    const unbound = {
      source: 'local:default',
      sessionId: 'session-a',
      cwd: undefined,
      scopedToSession: true
    }
    const scratch = {
      source: 'local:default',
      sessionId: 'session-a',
      cwd: scratchPath,
      scopedToSession: true
    }

    expect(matchesTerminalScope(unbound, 'local:default', 'session-a', undefined)).toBe(true)
    expect(matchesTerminalScope(unbound, 'local:default', 'session-b', undefined)).toBe(false)
    expect(matchesTerminalScope(scratch, 'local:default', 'session-a', scratchPath)).toBe(true)
    expect(matchesTerminalScope(scratch, 'local:default', 'session-b', scratchPath)).toBe(false)
  })

  it('falls back to computing scopeKey from session fields for legacy entries without scopeKey', () => {
    const legacy = {
      source: 'local:default',
      sessionId: 'session-a',
      cwd: 'D:\\dev\\aether'
    }
    expect(sessionTerminalScopeKey(legacy)).toBe(terminalScopeKey('local:default', 'session-b', 'd:/dev/aether/'))
  })
})
