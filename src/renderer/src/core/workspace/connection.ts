import type { AppSettings, EngineSnapshot } from '@shared/ipc'
import { sameRemoteService } from '@shared/remote-service-url'
import {
  getEngineSource,
  getEngineStorageKey,
  getExpectedEngine,
  isEngineReady,
  isRemoteEngine,
  subscribeEngineSource
} from '../engine/source'
import { t } from '../i18n'

interface Selection {
  source: string
  sessionId: string
  workspaceRoot: string
}
let selection: Selection | null = null
const listeners = new Set<() => void>()

/** Published only after AppProvider has selected the session for this endpoint. */
export function publishWorkspaceSelection(settings: AppSettings, source: string): void {
  if (isRemoteEngine() && (!isEngineReady() || source !== getEngineStorageKey() ||
      !sameRemoteService(settings.remoteBaseUrl, getExpectedEngine().baseUrl))) return
  const next = {
    source,
    sessionId: settings.lastSessionId.trim(),
    workspaceRoot: settings.remoteWorkspaceRoot.trim()
  }
  if (JSON.stringify(selection) === JSON.stringify(next)) return
  selection = next
  for (const listener of listeners) listener()
}

export function workspaceConnectionKey(): string {
  if (!isRemoteEngine()) return 'embedded'
  const source = getEngineStorageKey()
  const sessionId = selection?.sessionId
  const workspaceRoot = selection?.workspaceRoot ?? ''
  if (!isEngineReady() || !source || !sessionId || selection?.source !== source)
    return 'remote:unavailable'
  return JSON.stringify([source, sessionId, workspaceRoot])
}

export interface WorkspaceTarget {
  key: string
  generation: number
  expectedEngine: Pick<EngineSnapshot, 'mode' | 'baseUrl' | 'instanceId' | 'accountId'>
  sessionId: string
  workspaceRoot: string
  /**
   * Server-side binding version for this session workspace. The connection
   * target is captured before the first authenticated workspace response, so
   * this is populated after that response when available.
   */
  bindingEpoch?: string
}

export function captureWorkspaceTarget(): WorkspaceTarget {
  const key = workspaceConnectionKey()
  if (key === 'remote:unavailable') throw new Error(t('core.workspace.remoteNotReady'))
  return {
    key,
    generation: getEngineSource(),
    expectedEngine: getExpectedEngine(),
    sessionId: isRemoteEngine() ? selection!.sessionId : '',
    workspaceRoot: isRemoteEngine() ? selection!.workspaceRoot : ''
  }
}

export function assertWorkspaceTarget(target: WorkspaceTarget): void {
  if (target.key !== workspaceConnectionKey() || target.generation !== getEngineSource()) {
    throw new Error(t('core.workspace.switchedCancelled'))
  }
}

export function onWorkspaceConnectionChanged(listener: () => void): () => void {
  listeners.add(listener)
  const dispose = subscribeEngineSource(listener)
  return () => {
    listeners.delete(listener)
    dispose()
  }
}
