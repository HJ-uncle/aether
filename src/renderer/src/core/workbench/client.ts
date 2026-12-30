import { useEffect, useRef } from 'react'
import { request } from '../engine/client'
import { getEngineSource, getExpectedEngine, getEngineStorageKey } from '../engine/source'
import type { ClientSurfaceScope } from '../platform/surface-scope'
import { getTerminalState, getSessionStatus, isProjectTerminalWorkspace, matchesTerminalScope } from '../../features/terminal/terminal-store'
import { PREVIEW_FORMATS, WORKBENCH_ACTIONS, setWorkbenchConnected } from './capabilities'
import { isWorkbenchOwnerCurrent } from './connection-scope'
import { t } from '../i18n'

export interface WorkbenchCommand {
  requestId: string; sessionId: string; action: typeof WORKBENCH_ACTIONS[number]; args: { path?: string; line?: number; terminalId?: string; maxLines?: number; page?: number; expectedHash?: string }
  execution: { rootSessionId: string; rootRunId: string; ownerRunId: string }; expiresAt: number
  hostDelegation?: { kind: 'plugin'; pluginId: string; sessionId: string }
}
export interface WorkbenchAdapter {
  context(): Record<string, unknown> | Promise<Record<string, unknown>>
  open(path: string, line: number | undefined, current: () => boolean): Promise<Record<string, unknown>>
  /** Authoritative workspace root bound to the active session; never from model args. */
  workspacePath?(): string | null | undefined
}
/** Commands arrive from the authenticated engine, with an exact active-receipt check before execution. */
export function workbenchCommandMatchesSession(command: WorkbenchCommand, sessionId: string): boolean {
  if (command.sessionId !== sessionId) return false
  if (command.execution.rootSessionId === sessionId) return true
  return command.hostDelegation?.kind === 'plugin' && command.hostDelegation.sessionId === sessionId
    && typeof command.hostDelegation.pluginId === 'string' && command.hostDelegation.pluginId.length > 0
}
interface Registration { clientId: string; clientToken: string }
class WorkbenchRequestError extends Error { constructor(message: string, readonly code?: number) { super(message) } }
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export interface SessionTerminalsOptions {
  /** Authoritative workspace root bound to `sessionId`; never from model args. */
  workspacePath?: string | null
  /** Delegated plugin calls stay restricted to terminals created in `sessionId`. */
  pluginDelegated?: boolean
  /** Override engine storage key (mainly for deterministic unit tests). */
  source?: string
}

/**
 * Resolve read-only user PTYs visible to `sessionId`.
 * Real project directories share terminals across same-source root sessions,
 * while scratch/unbound sessions, different projects/sources, rebound stale
 * terminals and delegated plugin calls stay strictly isolated.
 */
export function sessionTerminals(sessionId: string, options: SessionTerminalsOptions = {}) {
  const source = options.source ?? getEngineStorageKey()
  const projectWorkspace = isProjectTerminalWorkspace(options.workspacePath) ? options.workspacePath : null
  const allowProjectShared = !options.pluginDelegated && projectWorkspace !== null
  return getTerminalState().sessions.filter(item => {
    if (item.source !== source) return false
    if (item.sessionId !== sessionId) {
      if (!allowProjectShared) return false
      return matchesTerminalScope(item, source, sessionId, projectWorkspace)
    }
    return matchesTerminalScope(item, source, sessionId, projectWorkspace)
  })
}
export function terminalSnapshot(sessionId: string, terminalId?: string, maxLines = 80, options: SessionTerminalsOptions = {}): Record<string, unknown> {
  const source = options.source ?? getEngineStorageKey()
  const projectWorkspace = isProjectTerminalWorkspace(options.workspacePath) ? options.workspacePath : null
  const sessions = sessionTerminals(sessionId, { ...options, source })
  const meta = (item: typeof sessions[number]) => ({
    scope: projectWorkspace !== null && matchesTerminalScope(item, source, sessionId, projectWorkspace) ? 'project' as const : 'session' as const,
    origin: item.sessionId === sessionId ? 'current-session' as const : 'shared-project' as const
  })
  if (!terminalId) return {
    terminals: sessions.slice(0, 100).map(item => ({ id: item.id, title: item.title, cwd: item.cwd, status: getSessionStatus(item.id), ...meta(item) })),
    hasMoreTerminals: sessions.length > 100,
    commandExecution: options.pluginDelegated
      ? 'execute_cmd / command_output / cancel_command 管理 AI 命令任务；这里是当前委托会话的用户终端，只读。'
      : 'execute_cmd / command_output / cancel_command 管理 AI 命令任务；这里包含当前项目共享的用户终端（origin=shared-project 表示由其他同项目会话打开），只读。'
  }
  const session = sessions.find(item => item.id === terminalId)
  if (!session) throw new Error(options.pluginDelegated
    ? t('core.workbench.terminalMissingDelegated')
    : t('core.workbench.terminalMissing'))
  const buffer = session.term.buffer.active
  const count = Math.max(1, Math.min(200, maxLines))
  const start = Math.max(0, buffer.length - count)
  const lines: string[] = []
  for (let i = start; i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? '')
  const output = lines.join('\n')
  return { terminalId, title: session.title, status: getSessionStatus(terminalId), ...meta(session), output: output.slice(-24000), truncated: start > 0 || output.length > 24000 }
}

/** Readiness acknowledges the actual selected preview, not just a setState call. */
export function waitForSessionPreview(sessionId: string, path: string, current: () => boolean, revision?: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (value?: Record<string, unknown>, error?: Error) => {
      if (settled) return
      settled = true; observer.disconnect(); clearTimeout(timer)
      if (error) reject(error); else resolve(value!)
    }
    const check = () => {
      if (!current()) return finish(undefined, new Error(t('core.workbench.sessionSwitched')))
      const panel = [...document.querySelectorAll<HTMLElement>('[data-document-path][data-file-read-status]')]
        .find(item => item.dataset.documentSession === sessionId && item.dataset.documentPath === path && item.getClientRects().length > 0 && item.dataset.documentActive !== 'false'
          && (revision === undefined || item.dataset.workbenchRequest === String(revision)))
      if (!panel || panel.dataset.fileReadStatus === 'loading') return
      const readStatus = panel.dataset.fileReadStatus
      if (readStatus === 'unavailable' || readStatus === 'receipt') return finish(undefined, new Error(t('core.workbench.previewReadFailed')))
      finish({ path, opened: true, foreground: true, readStatus, renderStatus: 'preview-requested', visualVerification: false })
    }
    const observer = new MutationObserver(check)
    const timer = setTimeout(() => finish(undefined, new Error(t('core.workbench.previewTimeout'))), 10_000)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-file-read-status', 'data-document-path', 'data-document-active', 'data-workbench-request', 'style', 'class'] })
    check()
  })
}

/** Work is the only mounted session bridge. */
export function useWorkbenchClient(sessionId: string | null, enabled: boolean, mode: ClientSurfaceScope, adapter: WorkbenchAdapter): void {
  const source = getEngineSource()
  const latest = useRef({ adapter, sessionId, source, mode, enabled })
  latest.current = { adapter, sessionId, source, mode, enabled }
  useEffect(() => {
    if (!enabled || !sessionId) return
    const expectedEngine = getExpectedEngine()
    let disposed = false
    let registration: Registration | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    const owner = crypto.randomUUID()
    const markConnected = (value: boolean) => { setWorkbenchConnected(source, sessionId, owner, value, mode) }
    let retryDelay = 3000
    let unsupported = false
    const current = () => isWorkbenchOwnerCurrent({ source, sessionId, mode, enabled }, latest.current, getEngineSource(), disposed)
    const send = async <T,>(path: string, body: unknown): Promise<T> => {
      const result = await request<T>({ method: 'POST', path, body, expectedEngine, toolProfile: 'general' })
      if (!result.ok) {
        if (path === '/workbench/clients' && (result.code === 404 || result.code === 40400)) unsupported = true
        throw new WorkbenchRequestError(result.message || t('core.workbench.connectFailed'), result.code)
      }
      return result.data as T
    }
    const disconnect = async (client: Registration) => {
      await send(`/workbench/clients/${client.clientId}/disconnect`, { clientToken: client.clientToken }).catch(() => {})
    }
    const run = async () => {
      try {
        let actions: readonly typeof WORKBENCH_ACTIONS[number][] = WORKBENCH_ACTIONS
        let client: Registration
        try { client = await send<Registration>('/workbench/clients', { sessionId, actions }) }
        catch (error) {
          if (!(error instanceof WorkbenchRequestError) || error.code !== 400) throw error
          actions = WORKBENCH_ACTIONS.filter(action => action !== 'artifact.render')
          client = await send<Registration>('/workbench/clients', { sessionId, actions })
        }
        if (!client || typeof client.clientId !== 'string' || typeof client.clientToken !== 'string') throw new Error(t('core.workbench.invalidConnectResp'))
        if (!current()) { await disconnect(client); return }
        registration = client; retryDelay = 3000; markConnected(true)
        while (current()) {
          const batch = await send<{ commands: WorkbenchCommand[] }>(`/workbench/clients/${client.clientId}/poll`, { clientToken: client.clientToken })
          if (!Array.isArray(batch?.commands)) throw new Error(t('core.workbench.invalidOpResp'))
          for (const command of batch.commands) {
            if (!current()) break
            const prefix = `/workbench/clients/${client.clientId}`
            const envelope = { clientToken: client.clientToken, requestId: command.requestId, execution: command.execution }
            let revoked = false
            const commandCurrent = () => !revoked && current() && command.expiresAt > Date.now()
            const state = await send<{ active: boolean }>(`${prefix}/state`, envelope)
            if (!commandCurrent() || !state.active || !workbenchCommandMatchesSession(command, sessionId)) continue
            let result: { success: boolean; output: string; metadata: { code: string; operationPerformed: boolean | 'unknown' } }
            // Rendering may outlive the ordinary poll lease. Retain only this
            // command's exact run identity while the original bytes are painted.
            const heartbeat = command.action === 'artifact.render' ? setInterval(() => {
              void send<{ active: boolean }>(`${prefix}/state`, envelope)
                .then(status => { if (!status.active) revoked = true }).catch(() => { revoked = true })
            }, 5000) : undefined
            try {
              const terminalOptions: SessionTerminalsOptions = {
                workspacePath: latest.current.adapter.workspacePath?.() ?? null,
                pluginDelegated: Boolean(command.hostDelegation)
              }
              const data = command.action === 'workspace.context'
                ? { ...await latest.current.adapter.context(), foreground: true, ...terminalSnapshot(sessionId, undefined, 80, terminalOptions), previewFormats: PREVIEW_FORMATS, actions }
                : command.action === 'terminal.read'
                  ? terminalSnapshot(sessionId, command.args.terminalId, command.args.maxLines, terminalOptions)
                  : command.action === 'artifact.render' ? await (await import('./render')).renderWorkbenchPage(sessionId, command.args, commandCurrent)
                  : command.action === 'artifact.open' && typeof command.args.path === 'string'
                    ? await latest.current.adapter.open(command.args.path, command.args.line, commandCurrent)
                    : (() => { throw new Error(t('core.workbench.unsupportedOp')) })()
              const output = JSON.stringify(data)
              if (output.length > (command.action === 'artifact.render' ? 6 * 1024 * 1024 : 64000)) throw new Error(t('core.workbench.stateTooLarge'))
              result = { success: true, output, metadata: { code: 'WORKBENCH_COMPLETED', operationPerformed: true } }
            } catch (error) {
              result = { success: false, output: message(error), metadata: { code: 'WORKBENCH_OPERATION_FAILED', operationPerformed: command.action === 'artifact.open' ? 'unknown' : false } }
            } finally { clearInterval(heartbeat) }
            if (commandCurrent()) await send(`${prefix}/results`, { ...envelope, result })
          }
        }
      } catch { /* Older engines do not expose this optional bridge; retry without blocking chat. */ }
      finally {
        markConnected(false)
        const previous = registration; registration = undefined
        if (previous) await disconnect(previous)
        if (current() && !unsupported) {
          retry = setTimeout(() => { void run() }, retryDelay)
          retryDelay = Math.min(retryDelay * 2, 30000)
        }
      }
    }
    void run()
    return () => {
      disposed = true; clearTimeout(retry); markConnected(false)
      if (registration) void disconnect(registration)
    }
  }, [sessionId, enabled, source, mode])
}
