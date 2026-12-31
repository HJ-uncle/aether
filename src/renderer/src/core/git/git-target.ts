import { hasEncodedPathTraversal, normalizeRelativeDotSegments } from '@shared/path-safety'
import type { EngineRequestInput } from '@shared/ipc'
import { request, requestOrThrow } from '../engine/client'
import type { GitResult } from '@shared/git-types'
import { classifyGitFailureCode, gitErrorMessage } from '@shared/git-error-state'
import {
  assertEngineSource,
  getEngineSource,
  getExpectedEngine,
  isRemoteEngine
} from '../engine/source'
import {
  assertWorkspaceTarget,
  captureWorkspaceTarget,
  type WorkspaceTarget
} from '../workspace/connection'
import { remoteWorkspaceContext, remoteWorkspaceRelativePath } from '../workspace/fs-client'
import { utilityChat, type UtilityChatInput } from '../engine/utility-chat'
import { recordRendererGitOutput } from './git-output-store'
import { localizeSharedMessage } from '../errors/localized-error'
import { t } from '../i18n'

type EngineIdentity = NonNullable<EngineRequestInput['expectedEngine']>
export interface GitTarget {
  readonly source: number
  readonly expectedEngine: Readonly<EngineIdentity>
  readonly sessionId: string
  readonly root: string
  readonly bindingEpoch: string
  readonly cwd: string
  readonly route: 'local' | 'session'
  readonly key: string
}
const owned = new WeakMap<GitTarget, { workspace?: WorkspaceTarget }>()
const changed = (): Error => new Error(t('core.gitTarget.targetChanged'))

/** Non-200 business envelopes retain their typed replay disposition. */
export class GitRequestError extends Error {
  constructor(readonly failure: Readonly<GitResult>) { super(failure.error || t('core.gitTarget.requestFailed')); this.name = 'GitRequestError' }
}
export function gitFailure(value: unknown, message = t('core.gitTarget.operationFailed')): GitResult {
  const normalize = (failure: GitResult): GitResult => {
    const classified = classifyGitFailureCode(failure.errorCode, failure.error || '')
    return classified
      ? { ...failure, error: localizeSharedMessage(gitErrorMessage(classified)), errorCode: classified }
      : failure
  }
  if (value instanceof GitRequestError) return normalize({ ...value.failure })
  const item = value && typeof value === 'object' ? value as Partial<GitResult> : undefined
  const codes: ReadonlyArray<GitResult['errorCode']> = [
    'ssh-passphrase',
    'divergent',
    'merge-conflict',
    'clone-cancelled',
    'git-busy',
    'workspace-unavailable',
    'git-not-installed',
    'status-limit-exceeded',
    'git-timeout',
    'dubious-ownership'
  ]
  const rawError = typeof item?.error === 'string' ? item.error : value instanceof Error ? value.message : message
  const knownCode = item?.errorCode && codes.includes(item.errorCode) ? item.errorCode : undefined
  const classified = classifyGitFailureCode(knownCode, rawError)
  return { success: false, error: classified ? localizeSharedMessage(gitErrorMessage(classified)) : rawError,
    ...(item?.executionDisposition === 'not_started' || item?.executionDisposition === 'may_have_effects'
      ? { executionDisposition: item.executionDisposition } : {}),
    ...(classified ? { errorCode: classified } : knownCode ? { errorCode: knownCode } : {}) }
}

function capture(): { source: number; expectedEngine: Readonly<EngineIdentity> } {
  return { source: getEngineSource(), expectedEngine: Object.freeze({ ...getExpectedEngine() }) }
}
function register(value: Omit<GitTarget, 'key'>, workspace?: WorkspaceTarget): GitTarget {
  const target = Object.freeze({
    ...value,
    key: JSON.stringify([
      value.source,
      value.expectedEngine,
      value.route,
      value.sessionId,
      value.root,
      value.bindingEpoch,
      value.cwd
    ])
  })
  owned.set(target, { workspace })
  return target
}
export function assertGitTarget(target: GitTarget): void {
  const owner = owned.get(target)
  if (
    !owner ||
    target.source !== getEngineSource() ||
    JSON.stringify(target.expectedEngine) !== JSON.stringify(getExpectedEngine())
  )
    throw changed()
  // Local Git works before the AI engine is ready; its authorization
  // still belongs to the main process allow-list, never to this renderer object.
  if (target.route === 'session') assertEngineSource(target.source)
  if (owner.workspace) assertWorkspaceTarget(owner.workspace)
}
function relative(root: string, path: string, rootAllowed = false): string {
  const base = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const candidate = path.replace(/\\/g, '/')
  const windows = /^(?:[A-Za-z]:\/|\/\/)/.test(base)
  const compare = (value: string): string => (windows ? value.toLowerCase() : value)
  let result = candidate
  if (compare(candidate) === compare(base) || compare(candidate).startsWith(`${compare(base)}/`))
    result = candidate.slice(base.length).replace(/^\/+/, '')
  else if (/^(?:[A-Za-z]:|\/)/.test(candidate)) throw new Error(t('core.gitTarget.dirNotInWorkspace'))
  if (!result && rootAllowed) return '.'
  if (
    !result ||
    result
      .split('/')
      .some((part) => !part || part === '.' || part === '..' || /[\u0000-\u001f\u007f:]/.test(part))
  )
    throw new Error(t('core.gitTarget.invalidPath'))
  return result
}
export function gitFilePath(path: string): string {
  if (hasEncodedPathTraversal(path)) throw new Error(t('core.gitTarget.mustBeRelative'))
  const candidate = normalizeRelativeDotSegments(path)
  if (
    /^(?:[A-Za-z]:|\/)/.test(candidate) ||
    !candidate ||
    candidate
      .split('/')
      .some((part) => !part || part === '.' || part === '..' || /[\u0000-\u001f\u007f:]/.test(part))
  )
    throw new Error(t('core.gitTarget.mustBeRelative'))
  return candidate
}
async function binding(sessionId: string, identity: ReturnType<typeof capture>): Promise<{ root: string; epoch: string }> {
  assertEngineSource(identity.source)
  const result = await requestOrThrow<{ root: string; epoch: string; contractVersion: number; mutationRequiresBinding: boolean }>({
    method: 'GET',
    path: '/git/binding',
    query: { sessionId },
    expectedEngine: identity.expectedEngine,
    toolProfile: 'general'
  })
  assertEngineSource(identity.source)
  const root = result?.root
  if (
    typeof root !== 'string' ||
    !/^(?:\/|\\\\|[A-Za-z]:[\\/])/.test(root) ||
    /[\u0000-\u001f\u007f]/.test(root) ||
    root
      .replace(/\\/g, '/')
      .split('/')
      .some((part) => part === '.' || part === '..')
  )
    throw new Error(t('core.gitTarget.noTaskWorkspace'))
  if (result.contractVersion !== 2 || result.mutationRequiresBinding !== true || typeof result.epoch !== 'string' || !result.epoch || result.epoch.length > 128)
    throw new Error(t('core.gitTarget.bindingUnsupported'))
  return { root, epoch: result.epoch }
}
/** Work always uses the engine's authenticated session resolver, including
 * generated embedded scratch roots outside the local IDE allow-list. */
export async function captureSessionGitTarget(sessionId: string, cwd: string): Promise<GitTarget> {
  const identity = capture()
  const id = sessionId.trim()
  if (!id || id.length > 256 || /[\u0000-\u001f\u007f]/.test(id))
    throw new Error(t('core.gitTarget.invalidTaskSession'))
  const { root, epoch } = await binding(id, identity)
  const target = register({
    ...identity,
    sessionId: id,
    root,
    bindingEpoch: epoch,
    cwd: relative(root, cwd, true),
    route: 'session'
  })
  assertGitTarget(target)
  return target
}
/** Capture the connection workspace without overriding any session binding. */
export async function captureWorkspaceGitTarget(cwd?: string): Promise<GitTarget> {
  const identity = capture()
  if (!isRemoteEngine()) {
    if (!cwd) throw new Error(t('core.gitTarget.invalidLocalDir'))
    return register({ ...identity, sessionId: '', root: '', bindingEpoch: '', cwd, route: 'local' })
  }
  const workspace = captureWorkspaceTarget()
  const context = await remoteWorkspaceContext()
  const snapshot = await binding(workspace.sessionId, identity)
  if (snapshot.root !== context.root) throw new Error(t('core.gitTarget.workspaceChanged'))
  assertWorkspaceTarget(workspace)
  const target = register(
    {
      ...identity,
      sessionId: workspace.sessionId,
      root: context.root,
      bindingEpoch: snapshot.epoch,
      cwd: remoteWorkspaceRelativePath(context, cwd ?? context.root) || '.',
      route: 'session'
    },
    workspace
  )
  assertGitTarget(target)
  return target
}
async function verifyBinding(target: GitTarget): Promise<void> {
  assertGitTarget(target)
  if (target.route === 'session') {
    const snapshot = await binding(target.sessionId, target)
    if (snapshot.root !== target.root || snapshot.epoch !== target.bindingEpoch)
      throw new Error(t('core.gitTarget.workspaceRebound'))
  }
  assertGitTarget(target)
}
async function scopedRequest<T>(target: GitTarget, input: EngineRequestInput, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw Object.assign(new Error(t('core.gitClient.requestCancelled')), { name: 'AbortError', code: 'ABORT_ERR' })
  await verifyBinding(target)
  if (signal?.aborted) throw Object.assign(new Error(t('core.gitClient.requestCancelled')), { name: 'AbortError', code: 'ABORT_ERR' })
  const result = await request<T>({
    ...input,
    expectedEngine: target.expectedEngine,
    toolProfile: 'general'
  }, signal ? { signal } : undefined)
  if (signal?.aborted) throw Object.assign(new Error(t('core.gitClient.requestCancelled')), { name: 'AbortError', code: 'ABORT_ERR' })
  await verifyBinding(target)
  if (!result.ok) throw new GitRequestError(Object.freeze(gitFailure(result.data, result.message || t('core.gitTarget.requestFailed'))))
  return result.data as T
}
export async function gitRead<T>(
  target: GitTarget,
  op: string,
  query: Record<string, string | undefined> = {},
  signal?: AbortSignal
): Promise<T> {
  const startedAt = Date.now()
  try {
    const res = await scopedRequest<T>(target, {
      method: 'GET',
      path: `/git/${op}`,
      query: { ...query, sessionId: target.sessionId, cwd: target.cwd, expectedRoot: target.root, bindingEpoch: target.bindingEpoch }
    }, signal)
    recordRendererGitOutput({ cwd: target.root || target.cwd, command: `git ${op}`, durationMs: Date.now() - startedAt, ok: true })
    return res
  } catch (error) {
    if (!signal?.aborted) {
      recordRendererGitOutput({
        cwd: target.root || target.cwd,
        command: `git ${op}`,
        durationMs: Date.now() - startedAt,
        ok: false,
        stderr: error instanceof Error ? error.message : String(error)
      })
    }
    throw error
  }
}
export async function gitAction<T>(
  target: GitTarget,
  op: string,
  payload: Record<string, unknown> = {}
): Promise<T> {
  const normalized = { ...payload }
  if (typeof normalized.path === 'string') normalized.path = gitFilePath(normalized.path)
  if (Array.isArray(normalized.paths))
    normalized.paths = normalized.paths.map((value) => gitFilePath(String(value)))
  const startedAt = Date.now()
  try {
    const res = await scopedRequest<T>(target, {
      method: 'POST',
      path: '/git/action',
      body: { ...normalized, sessionId: target.sessionId, cwd: target.cwd, expectedRoot: target.root, bindingEpoch: target.bindingEpoch, op }
    })
    const gitRes = res as Partial<GitResult> | null | undefined
    const ok = gitRes && typeof gitRes.success === 'boolean' ? gitRes.success : true
    recordRendererGitOutput({
      cwd: target.root || target.cwd,
      command: `git ${op}`,
      durationMs: Date.now() - startedAt,
      ok,
      stderr: !ok && typeof gitRes?.error === 'string' ? gitRes.error : undefined
    })
    return res
  } catch (error) {
    recordRendererGitOutput({
      cwd: target.root || target.cwd,
      command: `git ${op}`,
      durationMs: Date.now() - startedAt,
      ok: false,
      stderr: error instanceof Error ? error.message : String(error)
    })
    throw error
  }
}
export async function gitLocal<T>(
  target: GitTarget,
  action: (git: Window['aether']['git']) => Promise<T>
): Promise<T> {
  assertGitTarget(target)
  if (target.route !== 'local') throw new Error(t('core.gitTarget.taskNoLocalIpc'))
  if (!window.aether) throw new Error(t('core.common.ipcNotReady'))
  const result = await action(window.aether.git)
  assertGitTarget(target)
  return result
}
export async function gitLocalFallback<T>(
  target: GitTarget,
  action: (git: Window['aether']['git'], localCwd: string) => Promise<T>
): Promise<T> {
  assertGitTarget(target)
  if (isRemoteEngine()) throw new Error(t('core.gitTarget.remoteNoLocalIpc'))
  if (!window.aether) throw new Error(t('core.common.ipcNotReady'))
  const base = target.root.replace(/[\\/]+$/, '')
  if (!base) throw new Error(t('core.gitTarget.invalidLocalDir'))
  const rel = target.cwd && target.cwd !== '.' ? target.cwd.replace(/^[\\/]+/, '') : ''
  const localCwd = rel ? `${base}/${rel}` : target.root
  const result = await action(window.aether.git, localCwd)
  assertGitTarget(target)
  return result
}
export async function gitUtilityChat(
  target: GitTarget,
  input: UtilityChatInput
): Promise<{ text: string }> {
  await verifyBinding(target)
  const result = await utilityChat({ ...input, expectedEngine: target.expectedEngine })
  await verifyBinding(target)
  return result
}
