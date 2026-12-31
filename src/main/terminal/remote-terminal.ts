/** Authenticated PTY websocket transport owned by the Electron main process. */
import WebSocket from 'ws'
import { assertUpdateAdmission } from '../updates/admission'
import { randomUUID } from 'node:crypto'
import type { EngineSnapshot, TerminalCreateInput, TerminalExitInfo } from '../../shared/ipc'
import { engineTargetError } from '../engine/protocol'
import { engineHost } from '../engine/host'
import { assertTrustedCredentialTransport } from '../account/transport-trust'
import { getSettings } from '../settings-store'
import { getResolvedMainLocale, tMain } from '../i18n'

interface Target { snapshot: EngineSnapshot; headers: Record<string, string>; signal: AbortSignal }
function assertTargetTrust(target: Target): void {
  const h = target.headers
  assertTrustedCredentialTransport(target.snapshot.baseUrl, !!(h['X-Aether-Instance-Token'] || h['X-API-Key'] || h.Authorization))
}
interface Callbacks { onData: (id: string, chunk: string) => void; onExit: (info: TerminalExitInfo) => void }
interface Session extends Callbacks {
  id: string
  remoteId: string
  target: Target
  socket: WebSocket | null
  status: 'connecting' | 'connected' | 'disconnected' | 'exited'
  disposed: boolean
  abort: () => void
  connecting?: Promise<void>
  cancelConnection?: () => void
  disposePromise?: Promise<void>
}

/** One service instance is shared by IPC handlers; sessions are endpoint-bound. */
export class RemoteTerminalService {
  private readonly sessions = new Map<string, Session>()
  constructor(private readonly getTarget: () => Target, private readonly getSessionId: () => string = () => getSettings().lastSessionId.trim()) {}
  owns(id: string): boolean { return this.sessions.has(id) }

  private current(target: Target): boolean {
    const next = this.getTarget()
    return !target.signal.aborted && next.snapshot.phase === 'ready' && engineTargetError(next.snapshot, target.snapshot) === null
  }

  private creating = 0
  hasActivity(): boolean { return this.creating > 0 || this.sessions.size > 0 }

  async create(input: TerminalCreateInput, callbacks: Callbacks): Promise<{ id: string }> {
    assertUpdateAdmission()
    this.creating++
    try { return await this.createSession(input, callbacks) }
    finally { this.creating-- }
  }

  private async createSession(input: TerminalCreateInput, callbacks: Callbacks): Promise<{ id: string }> {
    const target = this.getTarget()
    if (target.snapshot.mode !== 'remote' || target.snapshot.phase !== 'ready') throw new Error(tMain('remoteTerminal.connectFirst'))
    const sessionId = input.sessionId?.trim() || this.getSessionId()
    if (!sessionId) throw new Error(tMain('remoteTerminal.missingSessionId'))
    if (![input.cols, input.rows].every(value => Number.isInteger(value) && value > 0)) throw new Error(tMain('remoteTerminal.invalidSize'))
    assertTargetTrust(target)
    const response = await fetch(`${target.snapshot.baseUrl.replace(/\/+$/, '')}/api/v1/terminal/create`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...target.headers },
      body: JSON.stringify({ sessionId, cols: input.cols, rows: input.rows, locale: getResolvedMainLocale() }),
      signal: AbortSignal.any([target.signal, AbortSignal.timeout(120_000)]), redirect: 'error'
    })
    const envelope = await response.json().catch(() => ({})) as { code?: number; message?: string; data?: { terminalId?: string } }
    const remoteId = envelope.data?.terminalId
    if (!response.ok || (envelope.code !== 200 && envelope.code !== 0) || typeof remoteId !== 'string' || !remoteId) throw new Error(envelope.message || tMain('remoteTerminal.createFailed', { status: response.status }))
    if (!this.current(target)) { await this.removeRemote(target, remoteId); throw new Error(tMain('remoteTerminal.connectionChangedCreateCancelled')) }
    const id = `remote:${randomUUID()}`
    const session: Session = {
      id, remoteId, target, socket: null, ...callbacks, status: 'disconnected', disposed: false,
      abort: () => undefined
    }
    this.sessions.set(id, session)
    try { await this.attach(session, target); return { id } }
    catch (error) { await this.dispose(id); throw error }
  }

  async reconnect(id: string): Promise<void> {
    const session = this.sessions.get(id)
    if (!session || session.disposed) throw new Error(tMain('remoteTerminal.closedCreateNew'))
    if (session.status === 'exited') throw new Error(tMain('remoteTerminal.exitedRestart'))
    const target = this.getTarget()
    if (target.snapshot.mode !== 'remote' || target.snapshot.phase !== 'ready' || target.signal.aborted) throw new Error(tMain('remoteTerminal.restoreEngineFirst'))
    if (engineTargetError(target.snapshot, session.target.snapshot)) throw new Error(tMain('remoteTerminal.identityChanged'))
    if (session.status === 'connected' && this.current(session.target)) return
    if (session.connecting) return session.connecting
    const connecting = this.attach(session, target)
    session.connecting = connecting
    try { await connecting }
    finally { if (session.connecting === connecting) session.connecting = undefined }
  }

  private async attach(session: Session, target: Target): Promise<void> {
    session.target.signal.removeEventListener('abort', session.abort)
    session.socket?.terminate()
    session.target = target
    const url = new URL(`${target.snapshot.baseUrl.replace(/\/+$/, '')}/api/v1/terminal/ws/${encodeURIComponent(session.remoteId)}`)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    assertTargetTrust(target)
    const socket = new WebSocket(url, { headers: target.headers, followRedirects: false, handshakeTimeout: 15_000 })
    session.socket = socket
    session.status = 'connecting'
    const active = (): boolean => !session.disposed && session.socket === socket
    let failConnection: (reason: string) => void = () => undefined
    const stop = (status: 'disconnected' | 'exited', reason: string, code = 1): void => {
      if (!active()) return
      failConnection(reason)
      this.end(session, status, code, reason)
    }
    session.abort = () => stop('disconnected', tMain('remoteTerminal.engineDisconnected'))
    socket.on('message', raw => {
      if (!active()) return
      if (!this.current(target)) { stop('disconnected', tMain('remoteTerminal.connectionChangedRetry')); return }
      try {
        const message = JSON.parse(raw.toString()) as { type?: string; data?: string; code?: number; message?: string }
        if (message.type === 'output' && typeof message.data === 'string') session.onData(session.id, message.data)
        else if (message.type === 'exit') stop('exited', tMain('remoteTerminal.processExited'), Number.isFinite(message.code) ? message.code! : 0)
        else if (message.type === 'error') {
          const reason = message.message || tMain('remoteTerminal.returnedError')
          stop(/terminal\b.*not found/i.test(reason) ? 'exited' : 'disconnected', reason)
        }
      } catch { stop('disconnected', tMain('remoteTerminal.invalidData')) }
    })
    socket.on('close', () => stop('disconnected', tMain('remoteTerminal.disconnected')))
    socket.on('error', () => stop('disconnected', tMain('remoteTerminal.connectFailed')))
    target.signal.addEventListener('abort', session.abort, { once: true })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => stop('disconnected', tMain('remoteTerminal.connectTimeout')), 15_000)
      let settled = false
      const finish = (reason?: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        session.cancelConnection = undefined
        if (reason) reject(new Error(reason)); else resolve()
      }
      failConnection = reason => finish(reason)
      session.cancelConnection = () => finish(tMain('remoteTerminal.closedConnectCancelled'))
      // The engine may accept the upgrade and immediately reject a missing PTY.
      // A native pong follows those frames and requires no application protocol change.
      const probe = randomUUID()
      socket.once('open', () => {
        if (!active() || !this.current(target)) { stop('disconnected', tMain('remoteTerminal.connectionChangedCancelled')); return }
        socket.ping(probe)
      })
      socket.on('pong', data => {
        if (data.toString() !== probe || !active() || settled) return
        if (!this.current(target)) { stop('disconnected', tMain('remoteTerminal.connectionChangedCancelled')); return }
        session.status = 'connected'
        finish()
      })
      if (target.signal.aborted) session.abort()
    })
  }

  private end(session: Session, status: 'disconnected' | 'exited', exitCode: number, reason?: string): void {
    if (session.disposed || session.status === 'exited' || session.status === status) return
    session.status = status
    session.target.signal.removeEventListener('abort', session.abort)
    const socket = session.socket
    session.socket = null
    socket?.terminate()
    // The server keeps the PTY when its socket drops. Only explicit disposal may
    // delete it, otherwise a brief network interruption would destroy user work.
    session.onExit({ id: session.id, exitCode, status, ...(reason ? { reason } : {}) })
  }
  private send(id: string, message: Record<string, unknown>): void {
    const session = this.sessions.get(id)
    if (!session || session.status !== 'connected' || session.disposed) return
    if (!this.current(session.target) || session.socket?.readyState !== WebSocket.OPEN) { this.end(session, 'disconnected', 1, tMain('remoteTerminal.disconnected')); return }
    session.socket.send(JSON.stringify(message))
  }
  write(id: string, data: string): void { this.send(id, { type: 'input', data }) }
  resize(id: string, cols: number, rows: number): void { if (cols > 0 && rows > 0) this.send(id, { type: 'resize', cols, rows }) }
  dispose(id: string): Promise<void> {
    const session = this.sessions.get(id); if (!session) return Promise.resolve()
    if (session.disposePromise) return session.disposePromise
    session.disposed = true
    const closing = Promise.resolve().then(async () => {
      session.target.signal.removeEventListener('abort', session.abort)
      session.cancelConnection?.()
      session.socket?.close()
      // Keep the local ownership record until the authenticated DELETE has
      // completed. A failed cleanup must remain retryable and observable.
      await this.removeRemote(session.target, session.remoteId)
      session.disposed = true
      this.sessions.delete(id)
      session.socket?.terminate()
    }).finally(() => { if (session.disposePromise === closing) session.disposePromise = undefined })
    session.disposePromise = closing
    return closing
  }
  async disposeAll(): Promise<void> { await Promise.all([...this.sessions.keys()].map(id => this.dispose(id))) }
  async disposeForIdentityChange(): Promise<string[]> {
    const failures: string[] = []
    await Promise.all([...this.sessions.keys()].map(async id => {
      const session = this.sessions.get(id)
      try { await this.dispose(id) }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        failures.push(message)
        // Keep the old endpoint/credential for a retry; never delete an old
        // tenant's PTY using credentials from the newly selected account.
        session?.onExit({ id, exitCode: 1, status: 'disconnected', reason: tMain('remoteTerminal.cleanupIncomplete', { message }),
          cleanupError: { code: 'PTY_CLEANUP_FAILED', message, errors: [{ phase: 'remote-delete', code: 'REMOTE_CLEANUP_FAILED', name: 'Error', message }] } })
      }
    }))
    return failures
  }
  private async removeRemote(target: Target, remoteId: string): Promise<void> {
    // Cleanup may outlive the original connection; an old snapshot is not current consent.
    assertTargetTrust(target)
    const response = await fetch(`${target.snapshot.baseUrl.replace(/\/+$/, '')}/api/v1/terminal/${encodeURIComponent(remoteId)}`, { method: 'DELETE', headers: target.headers, signal: AbortSignal.timeout(15_000), redirect: 'error' })
    const envelope = await response.json().catch(() => ({})) as { code?: number; message?: string; data?: { success?: boolean } }
    if (!response.ok || (envelope.code !== 200 && envelope.code !== 0) || envelope.data?.success !== true) {
      throw new Error(envelope.message || tMain('remoteTerminal.cleanupFailed', { status: response.status }))
    }
  }
}

export const remoteTerminalService = new RemoteTerminalService(() => ({ snapshot: engineHostSnapshot(), headers: engineHostHeaders(), signal: engineHostSignal() }))

// Narrow indirection avoids exposing the mutable EngineHost object to tests and
// keeps this transport's dependency surface to the three authenticated accessors.
function engineHostSnapshot(): EngineSnapshot { return engineHost.getSnapshot() }
function engineHostHeaders(): Record<string, string> { return engineHost.requestHeaders() }
function engineHostSignal(): AbortSignal { return engineHost.requestSignal }
