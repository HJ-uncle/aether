import type { ServiceCredentialContext } from '../../shared/account'
import { readAccountCredential, serviceCredentialRevision } from '../account/credential-store'
import type { AppSettings, EngineConnectionInput, EngineSnapshot, MeshEngineConnectInput, RemoteAuthCredential } from '../../shared/ipc'
import { getSettings, updateSettings, workspaceRootForConnection } from '../settings-store'
import { engineHost } from './host'
import { MeshEngineBridgeInstance, replaceActiveMeshBridge, stopActiveMeshBridge } from './mesh-bridge'
import { validateRemoteInstanceToken } from './protocol'
import { remoteAuthStatus, withRemoteAuthChange } from './remote-auth'
import { remoteAuthTarget, validateRemoteAuth } from './remote-auth-contract'
import { probeRemoteConnection } from './remote-probe'
import { assertRemoteTokenTargetChange, withRemoteInstanceTokenChange } from './remote-token'
import { assertLocalRuntimeAvailable } from './runtime'
import { sameRemoteService } from '../../shared/remote-service-url'
import { tMain } from '../i18n'

export const connectionKeys = ['engineMode', 'preferredPort', 'remoteBaseUrl', 'remoteWorkspaceRoot', 'autoStartEngine'] as const
type ConnectionPreferences = Pick<AppSettings, typeof connectionKeys[number]>
type NormalizedInput = EngineConnectionInput & { remoteWorkspaceRoot: string }

/** Generic settings IPC must preserve the difference between a partial edit and an explicitly supplied path. */
export function connectionInputForSettings(saved: AppSettings, patch: Partial<AppSettings>): EngineConnectionInput {
  const { engineMode, preferredPort, remoteBaseUrl, autoStartEngine } = { ...saved, ...patch }
  const input: EngineConnectionInput = { engineMode, preferredPort, remoteBaseUrl, autoStartEngine }
  if (patch.remoteWorkspaceRoot !== undefined) input.remoteWorkspaceRoot = patch.remoteWorkspaceRoot
  return input
}
interface PendingChange { controller: AbortController; committed: boolean }
let pending: PendingChange | null = null
const cancelled = (): Error => new Error(tMain('engConn.cancelled'))

export function assertEngineConnectionAvailable(): void {
  if (pending) throw new Error(tMain('engConn.busy'))
}
export function cancelPendingEngineConnection(): void {
  pending?.controller.abort(cancelled())
}
export async function stopEngineConnection(): Promise<EngineSnapshot> {
  const change = pending
  if (change) {
    cancelPendingEngineConnection()
    // A preflight never owned the current engine; stopping it here would disconnect A.
    if (!change.committed) {
      engineHost.setCheckingConnection(false)
      return engineHost.getSnapshot()
    }
  }
  await stopActiveMeshBridge()
  return engineHost.stop()
}

function normalize(input: EngineConnectionInput, saved: AppSettings): NormalizedInput {
  if (!input || (input.engineMode !== 'remote' && input.engineMode !== 'embedded') ||
      typeof input.remoteBaseUrl !== 'string' || typeof input.autoStartEngine !== 'boolean' ||
      !Number.isInteger(input.preferredPort) || input.preferredPort < 1 || input.preferredPort > 65535 ||
      (input.instanceToken !== undefined && typeof input.instanceToken !== 'string')) throw new Error(tMain('engConn.invalidSettings'))
  let url = input.remoteBaseUrl.trim()
  if (input.engineMode === 'remote') {
    try { url = remoteAuthTarget(url) }
    catch { throw new Error(tMain('engConn.invalidUrl')) }
  } else {
    if (input.instanceToken !== undefined || input.userCredential !== undefined) throw new Error(tMain('engConn.localNoCreds'))
    // Selecting local must also work with an invalid, dormant legacy remote preference.
    url = saved.remoteBaseUrl
  }
  assertRemoteTokenTargetChange(url)
  return {
    engineMode: input.engineMode, preferredPort: input.preferredPort, remoteBaseUrl: url,
    remoteWorkspaceRoot: workspaceRootForConnection(input.engineMode, url, input.remoteWorkspaceRoot), autoStartEngine: input.autoStartEngine,
    instanceToken: input.instanceToken === undefined ? undefined : validateRemoteInstanceToken(input.instanceToken),
    userCredential: input.userCredential == null ? input.userCredential : validateRemoteAuth(input.userCredential)
  }
}

/** Settings and both encrypted overrides commit together; no secret is included in public preferences. */
function save(input: NormalizedInput): void {
  const { instanceToken, userCredential, ...preferences } = input
  const persist = (): void => {
    const current = getSettings()
    if (connectionKeys.some(key => current[key] !== preferences[key])) updateSettings(preferences satisfies ConnectionPreferences)
  }
  const withAuth = (): void => withRemoteAuthChange(input.remoteBaseUrl, userCredential, persist)
  if (instanceToken === undefined) withAuth()
  else withRemoteInstanceTokenChange(input.remoteBaseUrl, instanceToken, withAuth)
}

// Saving the launch toggle must also work when the selected service is offline or its package is missing.
function startupPreferenceOnly(input: EngineConnectionInput, saved: AppSettings): boolean {
  return !!input && typeof input.autoStartEngine === 'boolean' && input.autoStartEngine !== saved.autoStartEngine &&
    input.engineMode === saved.engineMode && input.preferredPort === saved.preferredPort &&
    (input.remoteBaseUrl === saved.remoteBaseUrl || (saved.engineMode === 'remote' && typeof input.remoteBaseUrl === 'string' && sameRemoteService(input.remoteBaseUrl, saved.remoteBaseUrl))) &&
    (input.remoteWorkspaceRoot === undefined || input.remoteWorkspaceRoot === saved.remoteWorkspaceRoot) &&
    input.instanceToken === undefined && input.userCredential === undefined
}

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

async function startLocal(saved: AppSettings, snapshot: EngineSnapshot, signal: AbortSignal): Promise<void> {
  const previous = saved.engineMode === 'remote' && snapshot.mode === 'remote' && snapshot.phase === 'ready' &&
    sameRemoteService(saved.remoteBaseUrl, snapshot.baseUrl) ? { url: snapshot.baseUrl, root: engineHost.remoteWorkspaceRoot } : null
  let disconnected = false
  try {
    // When the previous stop failed (e.g. forced-unverified), snapshot.phase is 'error'
    // and host.stopping holds the rejected promise. Skip calling stop() again so start()
    // can verify the old process actually closed and recover instead of deadlocking.
    if (snapshot.phase !== 'idle' && snapshot.phase !== 'error') await engineHost.stop()
    disconnected = true
    signal.throwIfAborted()
    const next = await engineHost.start('embedded', '', '', false, undefined, signal)
    signal.throwIfAborted()
    if (previous && next.phase !== 'ready') throw new Error(next.error || tMain('engine.localNotReady'))
  } catch (cause) {
    signal.throwIfAborted() // An explicit stop owns the final state, even during recovery.
    if (!previous) throw cause
    const failure = (disconnected ? tMain('engConn.localStartFailPrefix') : tMain('engConn.prevDisconnectFailPrefix')) + errorText(cause)
    try {
      // Other preferences can change during startup. Restore only this connection's original settings.
      updateSettings({ engineMode: saved.engineMode, remoteBaseUrl: saved.remoteBaseUrl,
        preferredPort: saved.preferredPort, autoStartEngine: saved.autoStartEngine })
    } catch (recovery) {
      throw new Error(tMain('engConn.restoreSettingsFailed', { failure, error: errorText(recovery) }))
    }
    if (!disconnected) throw new Error(tMain('engConn.settingsRestored', { failure }))
    try {
      // Verify A again with its current credentials. Reconnecting cannot restore streams that already ended.
      const restored = await engineHost.start('remote', previous.url, previous.root, false, undefined, signal)
      signal.throwIfAborted()
      if (restored.phase !== 'ready' || restored.mode !== 'remote' || !sameRemoteService(restored.baseUrl, previous.url)) {
        throw new Error(restored.error || tMain('engConn.prevNotReady'))
      }
    } catch (recovery) {
      signal.throwIfAborted()
      throw new Error(tMain('engConn.reconnectFailed', { failure, error: errorText(recovery) }))
    }
    throw new Error(tMain('engConn.reconnected', { failure }))
  }
}

export async function applyEngineConnection(raw: EngineConnectionInput): Promise<EngineSnapshot> {
  assertEngineConnectionAvailable()
  const saved = getSettings(), snapshot = engineHost.getSnapshot()
  if (startupPreferenceOnly(raw, saved)) {
    updateSettings({ autoStartEngine: raw.autoStartEngine })
    return snapshot
  }
  const input = normalize(raw, saved)
  const remote = input.engineMode === 'remote'
  const sameLive = snapshot.phase === 'ready' && snapshot.mode === input.engineMode && (remote
    ? snapshot.baseUrl === input.remoteBaseUrl && engineHost.remoteWorkspaceRoot === input.remoteWorkspaceRoot
    : saved.preferredPort === input.preferredPort)
  if (sameLive && input.instanceToken === undefined && input.userCredential === undefined) {
    // A launch preference is independent of live transport: no probe, stream interruption or restart.
    save(input)
    return snapshot
  }
  return duringConnectionChange(async (signal, commit) => {
    const proof = remote ? await probeRemoteConnection(input.remoteBaseUrl, input, signal) : null
    if (!remote) assertLocalRuntimeAvailable()
    commit(() => save(input))
    await stopActiveMeshBridge()
    if (proof) {
      await engineHost.startVerifiedRemote(proof, input.remoteWorkspaceRoot, signal, null)
    } else await startLocal(saved, snapshot, signal)
  })
}

/**
 * One-click Mesh bridge engine takeover (Scheme 3):
 * 1) Start a localhost-only Ed25519 signing proxy targeting the paired host's Mesh port.
 * 2) Preflight `/health`, `/meta`, and `/api/v1/tools` through the proxy before touching the live engine.
 * 3) Switch EngineHost to the verified loopback bridge without mutating persisted `settings.json`,
 *    so app restarts cleanly fall back to the local engine and failures never stop the local engine.
 */
export async function connectMeshPeerEngine(input: MeshEngineConnectInput): Promise<EngineSnapshot> {
  assertEngineConnectionAvailable()
  if (!input || typeof input.nodeId !== 'string' || !input.nodeId.trim() || !Array.isArray(input.endpoints) || input.endpoints.length === 0) {
    throw new Error(tMain('engConn.invalidTargetHost'))
  }
  const peer = {
    nodeId: input.nodeId.trim(),
    displayName: (typeof input.displayName === 'string' && input.displayName.trim()) ? input.displayName.trim() : input.nodeId.trim()
  }
  return duringConnectionChange(async (signal, commit) => {
    const candidate = new MeshEngineBridgeInstance()
    let candidateAdopted = false
    try {
      const bridgeUrl = await candidate.start({
        nodeId: peer.nodeId,
        displayName: peer.displayName,
        endpoints: input.endpoints
      })
      const proof = await probeRemoteConnection(bridgeUrl, {}, signal)
      if (proof.issue) {
        throw new Error(proof.message || tMain('engConn.meshVerifyFailed'))
      }
      commit(() => { /* Intentionally ephemeral: never overwrite persisted engineMode in settings.json. */ })
      await replaceActiveMeshBridge(candidate)
      candidateAdopted = true
      await engineHost.startVerifiedRemote(proof, '', signal, peer)
    } catch (error) {
      if (!candidateAdopted) {
        await candidate.stop().catch(() => undefined)
      }
      throw error
    }
  })
}

/** A credential editor never has the authority to select another connection or write preferences. */
function selectedRemoteService(expected: string): string {
  if (typeof expected !== 'string') throw new Error(tMain('engConn.invalidCurrentUrl'))
  const url = remoteAuthTarget(expected), saved = getSettings(), live = engineHost.getSnapshot()
  if (saved.engineMode !== 'remote' || !sameRemoteService(saved.remoteBaseUrl, url) ||
      (live.phase === 'ready' && (live.mode !== 'remote' || !sameRemoteService(live.baseUrl, url)))) {
    throw new Error(tMain('engConn.connSwitchedCreds'))
  }
  return url
}
export function getServiceCredentialContext(expected: string): ServiceCredentialContext {
  const service = selectedRemoteService(expected), revision = serviceCredentialRevision(service)
  // A locked/unreadable personal identity must never be mistaken for a signed-out account.
  readAccountCredential(service)
  try { return { revision, status: remoteAuthStatus(service) } }
  catch { return { revision, status: null } } // An unreadable advanced override may be replaced or removed explicitly.
}
export async function applyServiceCredential(expected: string, revision: number, value: RemoteAuthCredential | null): Promise<EngineSnapshot> {
  assertEngineConnectionAvailable()
  const service = selectedRemoteService(expected)
  const assertEditCurrent = (): void => {
    if (readAccountCredential(service).credential) throw new Error(tMain('engConn.accountActive'))
    if (!Number.isSafeInteger(revision) || serviceCredentialRevision(service) !== revision) throw new Error(tMain('engConn.credRevChanged'))
  }
  assertEditCurrent()
  const credential = value === null ? null : validateRemoteAuth(value)
  return duringConnectionChange(async (signal, commit) => {
    const proof = await probeRemoteConnection(service, { userCredential: credential }, signal)
    // A personal login, logout, or target change may have committed while the probe awaited I/O.
    selectedRemoteService(service)
    assertEditCurrent()
    if (credential && proof.issue) throw new Error(proof.message || tMain('engConn.credUnverified'))
    const root = workspaceRootForConnection('remote', service)
    commit(() => withRemoteAuthChange(service, credential, () => undefined))
    await engineHost.startVerifiedRemote(proof, root, signal)
  })
}

/** Preflight never retires the active host. Stop/cancel only owns it after a successful synchronous commit. */
async function duringConnectionChange(run: (signal: AbortSignal, commit: (write: () => void) => void) => Promise<void>): Promise<EngineSnapshot> {
  const change: PendingChange = { controller: new AbortController(), committed: false }
  const { signal } = change.controller
  pending = change
  engineHost.setCheckingConnection(true)
  try {
    await run(signal, write => { signal.throwIfAborted(); write(); change.committed = true })
  } finally {
    if (pending === change) {
      pending = null
      engineHost.setCheckingConnection(false)
    }
  }
  // IPC callers and snapshot subscribers must see the same final state.
  return engineHost.getSnapshot()
}
