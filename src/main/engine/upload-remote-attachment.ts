import { tMain } from '../i18n'
import { randomUUID } from 'node:crypto'
import { ATTACHMENTS_DIRECTORY } from '../../shared/attachments'
import { engineHost } from './host'
import { engineTargetError } from './protocol'
import { rememberRemoteAttachment } from './remote-attachments'
import { validateRemoteWorkspaceRoot } from './remote-workspace'
import type { RemoteAttachmentInput, RemoteAttachmentResult } from '../../shared/ipc'

const activeUploads = new Map<string, AbortController>()
const UPLOAD_TIMEOUT_MS = 120_000

/** A stalled credential refresh must obey the same deadline as the HTTP transfer. */
function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    pending.then(value => {
      signal.removeEventListener('abort', abort)
      if (signal.aborted) reject(signal.reason)
      else resolve(value)
    }, error => {
      signal.removeEventListener('abort', abort)
      reject(error)
    })
    if (signal.aborted) abort()
  })
}

export function cancelRemoteAttachmentUpload(requestId: unknown, senderId: number): void {
  if (typeof requestId !== 'string') return
  activeUploads.get(`${senderId}:${requestId}`)?.abort()
}

/** File selection/drop/paste already expresses the upload intent. Keep the target
 * and session checks here; a second OS dialog can sit hidden behind the IDE forever. */
export async function uploadRemoteAttachment(input: RemoteAttachmentInput, senderId: number): Promise<RemoteAttachmentResult> {
  const target = engineHost.getSnapshot()
  const changed = engineTargetError(target, input.expectedEngine)
  if (!input.expectedEngine || changed) throw new Error(changed || tMain('upAtt.missingTarget'))
  if (target.mode !== 'remote' || target.phase !== 'ready') throw new Error(tMain('upAtt.connectRemoteFirst'))
  if (typeof input.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.requestId)) throw new Error(tMain('upAtt.invalidReqId'))
  if (typeof input.sessionId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(input.sessionId)) throw new Error(tMain('upAtt.invalidSessionId'))
  if (typeof input.fileName !== 'string' || !input.fileName.trim() || typeof input.type !== 'string') throw new Error(tMain('upAtt.invalidInfo'))
  const hasWorkspaceRoot = input.workspaceRoot !== undefined
  const hasBindingEpoch = input.bindingEpoch !== undefined
  if (hasWorkspaceRoot !== hasBindingEpoch) throw new Error(tMain('upAtt.missingBindingSnapshot'))
  const workspaceRoot = hasWorkspaceRoot ? validateRemoteWorkspaceRoot(input.workspaceRoot) : undefined
  const bindingEpoch = hasBindingEpoch ? input.bindingEpoch : undefined
  if (hasWorkspaceRoot && (!workspaceRoot || typeof bindingEpoch !== 'string' || !bindingEpoch.trim() || bindingEpoch.length > 256)) {
    throw new Error(tMain('upAtt.missingBindingSnapshot'))
  }
  if (!(input.data instanceof Uint8Array) || input.data.byteLength > 20 * 1024 * 1024) throw new Error(tMain('upAtt.max20M'))
  const key = `${senderId}:${input.requestId}`
  if (activeUploads.has(key)) throw new Error(tMain('upAtt.inProgress'))
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, engineHost.requestSignal, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)])
  activeUploads.set(key, controller)
  try {
    const headers = await untilAborted(engineHost.prepareRequestHeaders(), signal)
    signal.throwIfAborted()
    const suffix = input.fileName.match(/\.[a-zA-Z0-9]{1,12}$/)?.[0] ?? ''
    const fileName = `${randomUUID()}${suffix}`
    const serverPath = `${ATTACHMENTS_DIRECTORY}/${fileName}`
    const form = new FormData()
    form.set('sessionId', input.sessionId)
    form.set('path', serverPath)
    if (workspaceRoot && bindingEpoch) {
      form.set('expectedRoot', workspaceRoot)
      form.set('bindingEpoch', bindingEpoch)
    }
    form.set('file', new Blob([Uint8Array.from(input.data)], { type: input.type || 'application/octet-stream' }), fileName)
    const response = await fetch(`${target.baseUrl}/api/v1/workspace/upload`, { method: 'POST', headers, body: form, signal, redirect: 'error' })
    const result = await response.json() as { code?: number; message?: string }
    if (!response.ok || (result.code !== 0 && result.code !== 200)) throw new Error(result.message || tMain('upAtt.uploadHttpFail', { status: response.status }))
    signal.throwIfAborted()
    const infoResponse = await fetch(`${target.baseUrl}/api/v1/workspace/file/info?${new URLSearchParams({ sessionId: input.sessionId, path: serverPath, ...(workspaceRoot && bindingEpoch ? { expectedRoot: workspaceRoot, bindingEpoch } : {}) })}`, { headers, signal, redirect: 'error' })
    const info = await infoResponse.json() as { code?: number; message?: string; data?: { workspacePath?: unknown; size?: number } }
    if (!infoResponse.ok || (info.code !== 0 && info.code !== 200)) throw new Error(info.message || tMain('upAtt.cannotConfirmPath'))
    const path = validateRemoteWorkspaceRoot(info.data?.workspacePath)
    if (!path || info.data?.size !== input.data.byteLength) throw new Error(tMain('upAtt.verifyFailed'))
    signal.throwIfAborted()
    return {
      remoteUploadId: rememberRemoteAttachment(target, input.sessionId, serverPath, input.type),
      path: serverPath, name: input.fileName, type: input.type, size: input.data.byteLength
    }
  } catch (error) {
    if (signal.aborted) {
      if (signal.reason?.name === 'TimeoutError') throw new Error(tMain('upAtt.timeout'))
      if (controller.signal.aborted) throw new Error(tMain('upAtt.cancelled'))
      throw new Error(tMain('upAtt.connChanged'))
    }
    throw error
  } finally {
    activeUploads.delete(key)
  }
}
