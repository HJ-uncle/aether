import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { gitRoutes } from '../git.js'
import {
  GIT_REMOTE_TIMEOUT_MS,
  GIT_TIMEOUT_MS,
  gitCommandTimeoutMs,
  hardenEngineGitArgs
} from '../git-status-stream.js'

const scope = vi.hoisted(() => ({ base: '' }))
vi.mock('../../../../workspace/index.js', () => ({
  workspaceManager: {
    getWorkingDirectory: () => scope.base,
    getScratchDirectory: () => path.join(fixture, 'private', 'tenant', 'session'),
    getBindingSnapshot: () => ({ root: scope.base, epoch: 'fixture-epoch' }),
    withBindingLease: async (
      _context: unknown,
      _expected: unknown,
      action: (lease: { snapshot: { root: string; epoch: string }; assertCurrent(): void }) => Promise<unknown>
    ) => action({ snapshot: { root: scope.base, epoch: 'fixture-epoch' }, assertCurrent() {} }),
    resolveSafePath: (_context: unknown, name: string) => path.resolve(scope.base, name),
    canAccessExternalGitCommonDir: () => false
  }
}))

let app: FastifyInstance
let fixture: string

function git(cwd: string, args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env, windowsHide: true })
}

function init(cwd: string) {
  fs.mkdirSync(cwd, { recursive: true })
  git(cwd, ['init', '-b', 'main'])
  git(cwd, ['config', 'core.autocrlf', 'false'])
  git(cwd, ['config', 'user.name', 'Fixture'])
  git(cwd, ['config', 'user.email', 'fixture@example.invalid'])
  git(cwd, ['config', 'commit.gpgSign', 'false'])
  fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'initial\n')
  git(cwd, ['add', '--', 'tracked.txt'])
  git(cwd, ['commit', '-m', 'initial'])
}

beforeEach(async () => {
  fixture = path.resolve('.e2e-tmp', `git-stream-${randomUUID()}`)
  scope.base = path.join(fixture, 'repo')
  init(scope.base)
  app = Fastify()
  await app.register(gitRoutes)
  await app.ready()
})

afterEach(async () => {
  await app.close()
  vi.restoreAllMocks()
  if (!fixture.startsWith(path.resolve('.e2e-tmp') + path.sep)) throw new Error('Unsafe fixture path')
  fs.rmSync(fixture, { recursive: true, force: true })
})

it('supports two-phase tracked fast path on engine /git/status', async () => {
  fs.writeFileSync(path.join(scope.base, 'tracked.txt'), 'changed\nline2\n')
  fs.writeFileSync(path.join(scope.base, 'new-file.txt'), 'untracked\n')

  const fast = (await app.inject({ method: 'GET', url: '/git/status?sessionId=session&mode=tracked' })).json().data
  expect(fast).toMatchObject({
    success: true,
    isRepo: true,
    phase: 'tracked',
    untrackedMode: 'no',
    branch: 'main',
    branchInfo: { branch: 'main', upstream: null, ahead: null, behind: null }
  })
  expect(fast.files.map((f: { path: string }) => f.path)).toEqual(['tracked.txt'])
  expect(fast.files[0].additions).toBe(0)

  const complete = (await app.inject({ method: 'GET', url: '/git/status?sessionId=session&mode=complete' })).json().data
  expect(complete.phase).toBe('complete')
  expect(complete.untrackedMode).toBe('all')
  expect(complete.files.map((f: { path: string }) => f.path).sort()).toEqual(['new-file.txt', 'tracked.txt'])
})

it('degrades engine /git/status to --untracked-files=normal when untracked files exceed entryLimit', async () => {
  fs.writeFileSync(path.join(scope.base, 'tracked.txt'), 'initial\nadded\n')
  const nm = path.join(scope.base, 'node_modules', 'big-pkg')
  fs.mkdirSync(nm, { recursive: true })
  for (let i = 0; i < 25; i++) {
    fs.writeFileSync(path.join(nm, `f-${i}.js`), `module.exports = ${i}\n`)
  }

  const res = (await app.inject({ method: 'GET', url: '/git/status?sessionId=session&entryLimit=10' })).json().data
  expect(res).toMatchObject({
    success: true,
    isRepo: true,
    truncated: true,
    truncatedReason: 'entry-limit',
    truncatedLimit: 10,
    untrackedMode: 'normal'
  })
  expect(res.files.some((f: { path: string; additions: number }) => f.path === 'tracked.txt' && f.additions === 1)).toBe(true)
  expect(res.files.some((f: { path: string; changeType: string }) => f.path === 'node_modules/' && f.changeType === 'untracked')).toBe(true)
})

it('hardens read-only engine git args and applies tiered timeouts', () => {
  const statusArgs = hardenEngineGitArgs(['status', '--porcelain=v1'], 'win32')
  expect(statusArgs).toEqual([
    '-c', 'safe.bareRepository=explicit',
    '-c', 'core.hooksPath=NUL',
    '-c', 'core.fsmonitor=false',
    'status', '--porcelain=v1'
  ])
  const commitArgs = hardenEngineGitArgs(['commit', '-m', 'ok'], 'win32')
  expect(commitArgs).toEqual(['-c', 'safe.bareRepository=explicit', 'commit', '-m', 'ok'])

  expect(gitCommandTimeoutMs(['status', '-z'])).toBe(GIT_TIMEOUT_MS)
  expect(gitCommandTimeoutMs(['-c', 'core.fsmonitor=false', 'fetch', 'origin'])).toBe(GIT_REMOTE_TIMEOUT_MS)
})
