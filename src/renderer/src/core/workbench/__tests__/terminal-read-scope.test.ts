import { describe, expect, it, vi, beforeEach } from 'vitest'
import { isProjectTerminalWorkspace, matchesTerminalScope, terminalScopeKey, type TerminalSession } from '../../../features/terminal/terminal-store'

const mockState = vi.hoisted(() => ({
  sessions: [] as TerminalSession[],
  statuses: new Map<string, string>()
}))

vi.mock('../../../features/terminal/terminal-store', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../features/terminal/terminal-store')>()
  return {
    ...actual,
    getTerminalState: () => ({ sessions: mockState.sessions, activeId: null, creating: false, counter: mockState.sessions.length, closedAll: false, createFailed: null }),
    getSessionStatus: (id: string) => (mockState.statuses.get(id) ?? 'running') as 'running' | 'disconnected' | 'exited' | 'reconnecting'
  }
})

import { sessionTerminals, terminalSnapshot } from '../client'

function makeTerminal(partial: {
  id: string
  title: string
  source: string
  sessionId?: string
  cwd?: string
  lines?: string[]
  includeScopeKey?: boolean
}): TerminalSession {
  const lines = partial.lines ?? ['ready']
  const scopeKey = partial.includeScopeKey === false ? undefined : terminalScopeKey(partial.source, partial.sessionId, partial.cwd)
  return {
    id: partial.id,
    title: partial.title,
    source: partial.source,
    sessionId: partial.sessionId,
    cwd: partial.cwd,
    ...(scopeKey ? { scopeKey } : {}),
    scopedToSession: true,
    term: {
      buffer: {
        active: {
          length: lines.length,
          getLine: (index: number) => ({ translateToString: () => lines[index] ?? '' })
        }
      }
    } as unknown as TerminalSession['term'],
    fit: {} as TerminalSession['fit'],
    transport: { write: () => undefined, resize: () => undefined, dispose: () => undefined }
  }
}

const SCRATCH_A = 'C:\\Users\\demo\\AppData\\Roaming\\Aether\\engine\\state\\workspace\\default\\work-home-12345678-1234-1234-1234-1234567890ab'
const SCRATCH_B = 'C:\\Users\\demo\\AppData\\Roaming\\Aether\\engine\\state\\workspace\\default\\work-home-87654321-4321-4321-4321-ba0987654321'

describe('terminal.read controlled project sharing', () => {
  beforeEach(() => {
    mockState.statuses.clear()
    mockState.sessions = [
      makeTerminal({ id: 't-proj-a', title: '终端 1', source: 'local:default', sessionId: 'sess-a', cwd: 'D:\\dev\\aether', lines: ['dev server ready'] }),
      makeTerminal({ id: 't-proj-legacy', title: '终端 2', source: 'local:default', sessionId: 'sess-a', cwd: 'D:\\dev\\aether', lines: ['legacy'], includeScopeKey: false }),
      makeTerminal({ id: 't-other-proj', title: '终端 3', source: 'local:default', sessionId: 'sess-c', cwd: 'D:\\dev\\other', lines: ['other secret'] }),
      makeTerminal({ id: 't-remote', title: '终端 4', source: 'remote:srv-1', sessionId: 'sess-a', cwd: 'D:\\dev\\aether', lines: ['remote secret'] }),
      makeTerminal({ id: 't-scratch-a', title: '终端 5', source: 'local:default', sessionId: 'sess-sa', cwd: SCRATCH_A, lines: ['scratch a'] }),
      makeTerminal({ id: 't-unbound-a', title: '终端 6', source: 'local:default', sessionId: 'sess-ua', cwd: undefined, lines: ['unbound a'] })
    ]
  })

  it('shares real project terminals read-only across same-source root sessions with origin metadata', () => {
    expect(isProjectTerminalWorkspace('d:/dev/aether/')).toBe(true)
    expect(matchesTerminalScope(mockState.sessions[0], 'local:default', 'sess-b', 'd:/dev/aether/')).toBe(true)

    const listA = terminalSnapshot('sess-a', undefined, 80, { source: 'local:default', workspacePath: 'D:\\dev\\aether' }) as { terminals: Array<Record<string, unknown>> }
    expect(listA.terminals.map(item => [item.id, item.scope, item.origin])).toEqual([
      ['t-proj-a', 'project', 'current-session'],
      ['t-proj-legacy', 'project', 'current-session']
    ])

    const listB = terminalSnapshot('sess-b', undefined, 80, { source: 'local:default', workspacePath: 'd:/dev/aether/' }) as { terminals: Array<Record<string, unknown>> }
    expect(listB.terminals.map(item => [item.id, item.scope, item.origin])).toEqual([
      ['t-proj-a', 'project', 'shared-project'],
      ['t-proj-legacy', 'project', 'shared-project']
    ])

    const readB = terminalSnapshot('sess-b', 't-proj-a', 10, { source: 'local:default', workspacePath: 'd:/dev/aether/' })
    expect(readB).toMatchObject({ terminalId: 't-proj-a', scope: 'project', origin: 'shared-project', output: 'dev server ready' })
  })

  it('keeps delegated plugin requests restricted to the delegated session only', () => {
    expect(sessionTerminals('sess-b', { source: 'local:default', workspacePath: 'D:\\dev\\aether', pluginDelegated: true })).toEqual([])
    expect(() => terminalSnapshot('sess-b', 't-proj-a', 10, { source: 'local:default', workspacePath: 'D:\\dev\\aether', pluginDelegated: true }))
      .toThrow('终端不存在或不属于当前委托会话')

    const own = terminalSnapshot('sess-a', 't-proj-a', 10, { source: 'local:default', workspacePath: 'D:\\dev\\aether', pluginDelegated: true })
    expect(own).toMatchObject({ terminalId: 't-proj-a', scope: 'project', origin: 'current-session', output: 'dev server ready' })
  })

  it('isolates different projects, sources, scratch sandboxes, and unbound sessions', () => {
    expect(sessionTerminals('sess-b', { source: 'local:default', workspacePath: 'D:\\dev\\other' }).map(item => item.id)).toEqual(['t-other-proj'])
    expect(sessionTerminals('sess-b', { source: 'remote:srv-1', workspacePath: 'D:\\dev\\aether' }).map(item => item.id)).toEqual(['t-remote'])

    const scratchOwn = terminalSnapshot('sess-sa', undefined, 80, { source: 'local:default', workspacePath: SCRATCH_A }) as { terminals: Array<Record<string, unknown>> }
    expect(scratchOwn.terminals.map(item => [item.id, item.scope, item.origin])).toEqual([['t-scratch-a', 'session', 'current-session']])
    expect(sessionTerminals('sess-sb', { source: 'local:default', workspacePath: SCRATCH_B })).toEqual([])

    const unboundOwn = terminalSnapshot('sess-ua', undefined, 80, { source: 'local:default', workspacePath: null }) as { terminals: Array<Record<string, unknown>> }
    expect(unboundOwn.terminals.map(item => [item.id, item.scope, item.origin])).toEqual([['t-unbound-a', 'session', 'current-session']])
    expect(sessionTerminals('sess-ub', { source: 'local:default', workspacePath: null })).toEqual([])
  })

  it('does not leak old project terminals after a session rebinds to another workspace or loses binding', () => {
    expect(sessionTerminals('sess-a', { source: 'local:default', workspacePath: 'D:\\dev\\other' }).map(item => item.id)).toEqual(['t-other-proj'])
    expect(sessionTerminals('sess-a', { source: 'local:default', workspacePath: null })).toEqual([])
    expect(() => terminalSnapshot('sess-a', 't-proj-a', 10, { source: 'local:default', workspacePath: 'D:\\dev\\other' }))
      .toThrow('终端不存在或不属于当前会话/当前项目')
  })
})
