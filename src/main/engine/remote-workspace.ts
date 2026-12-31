import { tMain } from '../i18n'
import { posix, win32 } from 'node:path'
import { imageEditBaseForChat, INVALID_IMAGE_EDIT_BASE, isImageHostId, isImageConnectionRef, isImageReferenceMime, requireImageEditBaseAttachment } from '../../shared/model-kind'
import { mediaTurnOverridesForChat } from '../../shared/media-turn-overrides-contract'
import { directMediaForChat } from '../../shared/direct-media-contract'
import { normalizeImageDelegation } from '../../shared/image-delegation'
import type { EngineSnapshot } from '../../shared/ipc'
import { remoteAttachmentsForRequest } from './remote-attachments'
import type { AgentCollaborator } from '../../shared/subagent'

/** Validate a path for the server OS without resolving it on the client machine. */
export function validateRemoteWorkspaceRoot(value: unknown): string {
  if (typeof value !== 'string') throw new Error(tMain('remoteWs.rootMustBeString'))
  const root = value.trim()
  if (!root) return ''
  const hasControlCharacter = Array.from(root).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  if (hasControlCharacter || (!posix.isAbsolute(root) && !win32.isAbsolute(root))) {
    throw new Error(tMain('remoteWs.rootMustBeAbs'))
  }
  if (root.startsWith('\\') && !root.startsWith('\\\\')) {
    throw new Error(tMain('remoteWs.winRootAbs'))
  }
  return root
}

/** Existing sessions keep the execution directory recorded by their server. */
export function selectRemoteWorkspacePaths(runs: unknown, configuredRoot: string): string[] {
  if (!Array.isArray(runs)) throw new Error(tMain('remoteWs.invalidRuns'))
  if (runs.length > 0) {
    const latest = runs[runs.length - 1] as { workspacePaths?: unknown } | null
    if (!latest || !Array.isArray(latest.workspacePaths)) throw new Error(tMain('remoteWs.missingRuns'))
    return latest.workspacePaths.map((path: unknown) => {
      const root = validateRemoteWorkspaceRoot(path)
      if (!root) throw new Error(tMain('remoteWs.emptyPath'))
      return root
    })
  }
  const root = validateRemoteWorkspaceRoot(configuredRoot)
  return root ? [root] : []
}

interface RemoteChatContext {
  baseUrl: string
  headers: Record<string, string>
  signal: AbortSignal
  configuredRoot: string
  target?: Pick<EngineSnapshot, 'mode' | 'baseUrl' | 'instanceId' | 'accountId'>
}

/** Never transfer the client's workspace, attachments or implicit local context to a server. */
export async function prepareRemoteChatBody(body: unknown, context: RemoteChatContext): Promise<Record<string, unknown>> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error(tMain('remoteWs.invalidChatBody'))
  const input = body as Record<string, unknown>
  if (typeof input.sessionId !== 'string' || !input.sessionId.trim()) throw new Error(tMain('remoteWs.missingSessionId'))
  if (input.message !== undefined && typeof input.message !== 'string') throw new Error(tMain('remoteWs.messageMustBeText'))
  const imageEditBase = imageEditBaseForChat(input)
  const directMedia = directMediaForChat(input)
  const mediaTurnOverrides = mediaTurnOverridesForChat(input)
  if (imageEditBase && Array.isArray(input.attachments)) {
    const base = requireImageEditBaseAttachment(imageEditBase, input.attachments)
    if (base.remoteUploadId !== undefined && base.name !== undefined) throw new Error(INVALID_IMAGE_EDIT_BASE)
  }
  // These are server-side resource selectors. They contain identifiers only and
  // are safe to forward; local paths, inline skill contents and inline MCP
  // credentials remain deliberately stripped from remote requests.
  const allowed = [
    'message', 'sessionId', 'agentId', 'model', 'modelRef', 'subagentModel', 'utilityModel',
    'thinkingMode', 'memoryScope', 'memoryPolicyVersion', 'runId', 'skills', 'mcpServers', 'knowledgeBases', 'toolkits',
    'allowedTools', 'ragTopK', 'collaborators'
  ]
  const clean = Object.fromEntries(allowed.filter(key => input[key] !== undefined).map(key => [key, input[key]]))
  // Only the fixed output requirement may cross the remote boundary, never caller-supplied model configuration.
  if (input.requiredModelKind !== undefined) {
    if (input.requiredModelKind !== 'image') throw new Error(tMain('remoteWs.invalidImageReq'))
    clean.requiredModelKind = 'image'
  }
  if (input.requiredImageHostModel !== undefined) {
    if (clean.requiredModelKind !== 'image' || !isImageHostId(input.requiredImageHostModel)) throw new Error(tMain('remoteWs.invalidImageHost'))
    clean.requiredImageHostModel = input.requiredImageHostModel
  }
  if (!directMedia && !clean.requiredModelKind && input.imageDelegation !== undefined) {
    const delegation = normalizeImageDelegation(input.imageDelegation)
    if (!delegation || (delegation.state === 'ready') !== (input.imageGenerationModelRef !== undefined)) {
      throw new Error(tMain('remoteWs.imageConfigMismatch'))
    }
    clean.imageDelegation = delegation
  }
  if (input.imageGenerationModelRef !== undefined) {
    if (clean.requiredModelKind === 'image' || !isImageConnectionRef(input.imageGenerationModelRef)) throw new Error(tMain('remoteWs.invalidImageConn'))
    clean.imageGenerationModelRef = input.imageGenerationModelRef
  }
  for (const [field, label] of [
    ['videoGenerationModelRef', tMain('queueGw.slotVideo')],
    ['audioTtsModelRef', tMain('queueGw.slotTts')],
    ['audioTranscriptionModelRef', tMain('queueGw.slotTranscription')],
    ['audioMusicModelRef', tMain('queueGw.slotMusic')]
  ] as const) {
    if (input[field] !== undefined) {
      if (clean.requiredModelKind === 'image' || !isImageConnectionRef(input[field])) throw new Error(tMain('remoteWs.invalidSlotConn', { label }))
      clean[field] = input[field]
    }
  }
  if (input.collaborators !== undefined) {
    if (!Array.isArray(input.collaborators) || input.collaborators.length > 8) throw new Error(tMain('remoteWs.maxCollaborators'))
    clean.collaborators = input.collaborators.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(tMain('remoteWs.invalidCollaborator'))
      const selector = item as Record<string, unknown>
      const value: AgentCollaborator = {}
      for (const key of ['agentId', 'resumeRunId', 'instanceKey', 'description'] as const) {
        if (selector[key] !== undefined) {
          if (typeof selector[key] !== 'string' || !selector[key].trim() || selector[key].length > (key === 'description' ? 100 : key === 'instanceKey' ? 128 : 256)) throw new Error(tMain('remoteWs.invalidCollaboratorId'))
          value[key] = selector[key].trim()
        }
      }
      if (selector.builtinRole !== undefined) {
        if (typeof selector.builtinRole !== 'string' || !['research', 'executor', 'general'].includes(selector.builtinRole) || value.agentId || value.resumeRunId) throw new Error(tMain('remoteWs.invalidBuiltinRole'))
        value.builtinRole = selector.builtinRole as AgentCollaborator['builtinRole']
        if (!value.instanceKey || !/^[a-zA-Z0-9_-]{1,128}$/.test(value.instanceKey)) throw new Error(tMain('remoteWs.invalidInstanceKey'))
      }
      if (value.instanceKey && !value.builtinRole) throw new Error(tMain('remoteWs.instanceKeyNeedsRole'))
      if (selector.task !== undefined) {
        if (typeof selector.task !== 'string' || !selector.task.trim() || selector.task.length > 65536) throw new Error(tMain('remoteWs.invalidTask'))
        value.task = selector.task
      }
      if (!value.agentId && !value.resumeRunId && !value.builtinRole) throw new Error(tMain('remoteWs.collaboratorRequired'))
      // Only server-owned identities cross this boundary; custom prompts,
      // credentials and local resource configuration are resolved by the server.
      return value
    })
  }
  for (const key of ['skills', 'mcpServers', 'knowledgeBases', 'allowedTools', 'toolkits']) {
    if (clean[key] !== undefined) {
      if (!Array.isArray(clean[key]) || clean[key].some(item => typeof item !== 'string' || item.length > 256)) {
        throw new Error(tMain('remoteWs.invalidSelector', { key }))
      }
      clean[key] = [...new Set(clean[key] as string[])]
    }
  }
  if (clean.memoryScope !== undefined && (typeof clean.memoryScope !== 'string' || !['off', 'global', 'session'].includes(clean.memoryScope))) {
    throw new Error(tMain('remoteWs.invalidMemoryScope'))
  }
  if (clean.memoryPolicyVersion !== undefined && clean.memoryPolicyVersion !== 1) {
    throw new Error(tMain('remoteWs.invalidMemoryPolicy'))
  }
  if (clean.ragTopK !== undefined && (typeof clean.ragTopK !== 'number' || !Number.isInteger(clean.ragTopK) || clean.ragTopK < 0 || clean.ragTopK > 50)) {
    throw new Error(tMain('remoteWs.invalidRagTopK'))
  }
  if (input.toolResponse !== undefined) {
    if (!input.toolResponse || typeof input.toolResponse !== 'object' || Array.isArray(input.toolResponse)) {
      throw new Error(tMain('remoteWs.invalidToolResp'))
    }
    const response = input.toolResponse as Record<string, unknown>
    const fields = ['runId', 'requestId', 'toolCallId', 'name', 'output']
    clean.toolResponse = Object.fromEntries(fields.filter(key => response[key] !== undefined).map(key => [key, response[key]]))
    // The server restores the immutable original request when answering an approval.
    return clean
  }
  if (mediaTurnOverrides) clean.mediaTurnOverrides = mediaTurnOverrides
  if (directMedia) clean.directMedia = directMedia
  const response = await fetch(`${context.baseUrl}/api/v1/chat/runs?${new URLSearchParams({ sessionId: input.sessionId })}`, {
    redirect: 'error',
    headers: { ...context.headers, Accept: 'application/json' },
    signal: context.signal
  })
  const result = await response.json() as { code?: number; message?: string; data?: { runs?: unknown } }
  if (!response.ok || (result.code !== 200 && result.code !== 0)) {
    throw new Error(tMain('remoteWs.readRootFailed', { detail: result.message || `HTTP ${response.status}` }))
  }
  context.signal.throwIfAborted()
  // Task sessions start in a server sandbox; only connection sessions use the configured root.
  // Existing runs still retain the immutable directory recorded by the server.
  clean.workspacePaths = selectRemoteWorkspacePaths(result.data?.runs, input.sessionId.startsWith('work-') ? '' : context.configuredRoot)
  const attachments = context.target ? remoteAttachmentsForRequest(input.attachments, context.target, input.sessionId) : []
  if (attachments.length) clean.attachments = attachments
  if (imageEditBase) {
    const base = requireImageEditBaseAttachment(imageEditBase, attachments)
    if (!isImageReferenceMime(base.type)) throw new Error(INVALID_IMAGE_EDIT_BASE)
    clean.imageEditBase = imageEditBase
    if (input.workspaceRoot !== undefined || input.workspaceBindingEpoch !== undefined) {
      const root = validateRemoteWorkspaceRoot(input.workspaceRoot)
      if (!root || typeof input.workspaceBindingEpoch !== 'string' || !input.workspaceBindingEpoch.trim() || input.workspaceBindingEpoch.length > 512)
        throw new Error(tMain('remoteWs.baseEpochInvalid'))
      clean.workspaceRoot = root
      clean.workspaceBindingEpoch = input.workspaceBindingEpoch
    }
  }
  return clean
}
