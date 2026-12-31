import { toolProfileHeaders } from './tool-profile'
import type { EngineSnapshot } from '../../shared/ipc'
import { hasEncodedPathTraversal } from '../../shared/path-safety'
import { tMain } from '../i18n'

export type EngineIdentity = Pick<EngineSnapshot, 'mode' | 'baseUrl' | 'instanceId' | 'accountId'>

/** Public connection identity used to fence delayed renderer work. */
export function engineIdentityOf(snapshot: EngineSnapshot): EngineIdentity {
  return {
    mode: snapshot.mode,
    baseUrl: snapshot.baseUrl,
    instanceId: snapshot.instanceId,
    accountId: snapshot.accountId ?? null
  }
}

export function engineTargetError(snapshot: EngineSnapshot, expected?: EngineIdentity): string | null {
  return expected && (snapshot.mode !== expected.mode || snapshot.baseUrl !== expected.baseUrl || snapshot.instanceId !== expected.instanceId || (snapshot.accountId ?? null) !== (expected.accountId ?? null))
    ? tMain('engine.targetSwitched')
    : null
}

export interface EngineManifest {
  version: string
  buildId: string
  protocolVersion: 1
  toolProfiles: string[]
  subagentSchemaVersion: 1
}

export const RUNTIME_LAUNCH_CONTRACT_VERSION = 1

export interface EngineMeta extends EngineManifest {
  instanceId: string
  /** Optional in older Engine builds; used to prove launcher parity. */
  launchContract?: EngineLaunchContractSummary
}

export interface EngineLaunchContractSummary {
  contractVersion: number
  profile: 'full' | 'cli-lite'
  configProfile?: string
  workspaceRoot?: string
  configFiles?: Record<string, string | undefined>
  storage?: Record<string, string>
  features?: Record<string, unknown>
  instructionPolicy?: { maxBytes: number; fallbackFilenames: string[] }
  workspaceBindingMode?: string
  precedence?: string[]
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(tMain('engine.invalidProtocol'))
  }
  return value as Record<string, unknown>
}

export function parseEngineManifest(value: unknown): EngineManifest {
  const data = record(value)
  if (
    typeof data.version !== 'string' ||
    !data.version.trim() ||
    data.version === 'unknown' ||
    typeof data.buildId !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(data.buildId) ||
    data.protocolVersion !== 1 ||
    data.subagentSchemaVersion !== 1
  ) {
    throw new Error(tMain('engineProto.incompatible'))
  }
  return data as unknown as EngineManifest
}

export function parseEngineMeta(value: unknown, expectedBuildId?: string): EngineMeta {
  const envelope = record(value)
  if (envelope.code !== 200 && envelope.code !== 0) throw new Error(tMain('engineProto.metaFailed'))
  const manifest = parseEngineManifest(envelope.data)
  const data = record(envelope.data)
  if (typeof data.instanceId !== 'string' || !data.instanceId.trim()) {
    throw new Error(tMain('engineProto.invalidInstance'))
  }
  if (expectedBuildId && manifest.buildId !== expectedBuildId) {
    throw new Error(tMain('engineProto.buildMismatch'))
  }
  const launchContract = data.launchContract && typeof data.launchContract === 'object' && !Array.isArray(data.launchContract)
    ? data.launchContract as EngineLaunchContractSummary
    : undefined
  if (launchContract && launchContract.contractVersion !== RUNTIME_LAUNCH_CONTRACT_VERSION) {
    throw new Error(tMain('engineProto.configIncompatible'))
  }
  return { ...manifest, instanceId: data.instanceId, ...(launchContract ? { launchContract } : {}) }
}

export function assertEngineHealth(value: unknown): void {
  const envelope = record(value)
  if ((envelope.code !== 200 && envelope.code !== 0) || record(envelope.data).status !== 'ok') {
    throw new Error(tMain('engineProto.healthInvalid'))
  }
}

/**
 * Distinguish the two credentials checked by the remote handshake.
 *
 * The engine validates the instance token before the user credential. A bad
 * instance token therefore has a stable message, while API key/JWT failures
 * come from the user-auth middleware. Keep this mapping deliberately narrow:
 * an unknown 401 must retain the conservative instance-token guidance instead
 * of guessing which credential failed.
 */
export type EngineProbeAuthFailure = 'instance-token' | 'user-credential' | 'unknown'

export function classifyEngineProbeAuthFailure(message: unknown): EngineProbeAuthFailure {
  if (typeof message !== 'string') return 'unknown'
  const normalized = message.trim()
  if (/^invalid or missing instance token$/i.test(normalized)) return 'instance-token'
  if (
    /^authentication required$/i.test(normalized) ||
    /^invalid api key(?::|$)/i.test(normalized) ||
    /^invalid jwt(?::|$)/i.test(normalized) ||
    /^invalid (?:account )?session(?::|$)/i.test(normalized) ||
    /^登录已失效/.test(normalized) ||
    /^jwt authentication is not configured$/i.test(normalized)
  ) return 'user-credential'
  return 'unknown'
}

/** A manually started loopback development engine may use its standalone auth contract. */
export function remoteInstanceToken(url: string, configuredToken?: string): string {
  const parsed = new URL(url)
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error(tMain('engineProto.remoteUrlHttp'))
  }
  const token = validateRemoteInstanceToken(configuredToken ?? '')
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]'
  if (!token && !loopback) {
    throw new Error(tMain('engineProto.instanceTokenRequired'))
  }
  return token
}

/** Both saved and environment credentials use the same HTTP-header validation. */
export function validateRemoteInstanceToken(value: string): string {
  const token = value.trim()
  if (token.length > 4096) throw new Error(tMain('engineProto.tokenTooLong'))
  for (const character of token) {
    const code = character.charCodeAt(0)
    if (code < 32 || code === 127) throw new Error(tMain('engineProto.tokenControlChar'))
    if (code > 255) throw new Error(tMain('engineProto.tokenInvalidChar'))
  }
  return token
}

// These routes observe engine-owned records; none resolves a local IDE workspace path.
const REMOTE_READ_ROUTES = [
  // Work scratch and project Git resolve the same authenticated session owner.
  /^\/api\/v1\/git\/(?:binding|lease)$/,
  /^\/(health|meta|metrics)$/,
  /^\/api\/v1\/performance\/runtime$/,
  /^\/api\/v1\/(models|models\/capability-defs|tools|system-tools|external-skills|changes|todos)$/,
  // Deferred change bodies are retrieved individually; the engine verifies session ownership.
  /^\/api\/v1\/changes\/(?!keep-all$|keep-many$|revert-preview$|revert-batch$)[a-zA-Z0-9_-]+$/,
  /^\/api\/v1\/agents(?:\/[a-zA-Z0-9_-]+)?$/,
  /^\/api\/v1\/toolkits$/,
  /^\/api\/v1\/sessions\/[a-zA-Z0-9_-]+\/toolkits$/,
  /^\/api\/v1\/conversation\/(sessions|history|archive|display|message-body|result-asset(?:\/thumbnail)?)$/,
  /^\/api\/v1\/(mcp\/servers(?:\/[a-zA-Z0-9_-]+)?|skills(?:\/[a-zA-Z0-9_.-]+)?|knowledge\/(?:formats|documents(?:\/[a-zA-Z0-9_-]+)?|bases(?:\/[a-zA-Z0-9_-]+)?|status))$/,
  /^\/api\/v1\/skills\/imports(?:\/[a-zA-Z0-9_-]+)?(?:\/chunks)?$/,
  /^\/api\/v1\/chat\/(snapshot|status|runs|stream)$/,
  /^\/api\/v1\/chat\/snapshot\/(?:projection|body|children(?:\/[^/?#]+)?)$/,
  /^\/api\/v1\/chat\/admission\/context$/,
  /^\/api\/v1\/security\/(mode|policies|network-policy|guardian)$/,
  // Remote Explorer/editor requests are session-scoped by the engine. They
  // carry only a relative path and never resolve the IDE's local workspace.
  /^\/api\/v1\/workspace\/(files|directory|file\/(info|content|thumbnail))$/,
  /^\/api\/v1\/git\/(status|branch-info|divergence|incoming|diff|head-file|head-file-content|list-branches|list-remote-branches|list-remotes|list-stashes|stash-show|stash-show-files|list-tags|log|commit-show|show-commit-file|file-history|blame|user-name|list-authors)$/,
  /^\/api\/v1\/terminal\/create$/,
  /^\/api\/v1\/mcp\/config\/export$/,
  /^\/api\/v1\/mcp\/servers\/[a-zA-Z0-9_-]+\/(?:resources|prompts)$/,
  /^\/api\/v1\/codegraph\/status$/,
  // Remote Monaco language service requests are session-scoped by the
  // engine and never resolve a client-local workspace path.
  /^\/api\/v1\/lsp\/request$/,
  /^\/api\/v1\/lsp\/adapters$/,
  /^\/api\/v1\/subagent\/runs(?:\/[a-zA-Z0-9_-]+(?:\/events)?)?$/,
  // Capability negotiation alone is insufficient: the discovery read must
  // reach the same remote owner to observe later-page children without SSE.
  /^\/api\/v1\/subagent\/(?:capabilities|discovery)$/,
  /^\/api\/v1\/collaboration\/capabilities$/,
  /^\/api\/v1\/model-gateways\/(?:capabilities|models)$/,
  /^\/api\/v1\/collaboration\/roots\/[^/?#]+\/(?:controller-context|controller-receipts\/[^/?#]+)$/,
  /^\/api\/v1\/collaboration\/roots\/[^/?#]+\/participants\/[^/?#]+\/receipts$/,
  /^\/api\/v1\/subagent\/runs\/[a-zA-Z0-9_-]+\/tools(?:\/[a-zA-Z0-9_-]+)?$/,
  /^\/api\/v1\/command-jobs(?:\/[a-zA-Z0-9_-]+(?:\/output)?)?$/,
  // Scheduled Work tasks are engine-owned and scoped by their stored session.
  /^\/api\/v1\/cron$/,
  /^\/api\/v1\/cron\/(?:capabilities|notifications|events)$/,
  /^\/api\/v1\/cron\/runtime\/status$/,
  /^\/api\/v1\/cron\/[a-zA-Z0-9_-]+(?:\/runs|\/memory)?$/,
  /^\/api\/v1\/cron\/runs\/[a-zA-Z0-9_-]+$/,
  /^\/api\/v1\/sessions\/[a-zA-Z0-9_-]+\/binding$/,
  /^\/api\/v1\/memory\/(settings|recall\/[a-zA-Z0-9_.:-]+|list|graph|[a-zA-Z0-9_.:-]+)$/,
  /^\/api\/v1\/media\/(?:assets(?:\/[a-zA-Z0-9_-]+(?:\/stream)?)?|jobs(?:\/[a-zA-Z0-9_-]+)?|graph|export\/capabilities|exports)$/
]

const REMOTE_STEER_ROUTE = /^\/api\/v1\/sessions\/[a-zA-Z0-9_-]+\/steer$/
const REMOTE_CHAT_ROUTES = [
  REMOTE_STEER_ROUTE,
  // Tokens and exact execution identity remain in the authenticated POST body.
  /^\/api\/v1\/workbench\/clients$/,
  /^\/api\/v1\/workbench\/clients\/[a-zA-Z0-9_-]+\/(?:poll|state|results|disconnect)$/,
  /^\/api\/v1\/chat\/admission\/receipt$/,
  // Durable Work continuation retries verify the exact predecessor and
  // request key through this authenticated engine-side receipt. Keep it in
  // the remote allow-list alongside ordinary admission receipts; otherwise
  // an unknown ACK leaves the queue stuck in admission-unknown and blocks the
  // next continuation attempt before its POST can be sent.
  /^\/api\/v1\/chat\/continuation\/receipt$/,
  /^\/api\/v1\/chat(?:\/cancel)?$/,
  /^\/api\/v1\/conversation\/search\/stream$/,
  /^\/api\/v1\/utility\/chat$/,
  /^\/api\/v1\/models(?:\/detect-capabilities|\/[a-zA-Z0-9_-]+\/(?:test|discover-capabilities))?$/,
  /^\/api\/v1\/model-gateways\/import$/,
  /^\/api\/v1\/subagent\/cancel$/,
  /^\/api\/v1\/collaboration\/roots\/[^/?#]+\/messages$/,
  /^\/api\/v1\/subagent\/runs\/[a-zA-Z0-9_-]+\/cancel$/,
  /^\/api\/v1\/command-jobs\/[a-zA-Z0-9_-]+\/(?:cancel|restart)$/,
  /^\/api\/v1\/cron(?:\/[a-zA-Z0-9_-]+(?:\/(?:enable|disable|run))?)?$/,
  /^\/api\/v1\/mcp\/servers\/[a-zA-Z0-9_-]+\/test$/,
  /^\/api\/v1\/mcp\/servers(?:\/[a-zA-Z0-9_-]+)?\/(?:enable|disable)$/,
  /^\/api\/v1\/mcp\/elicitations\/[a-zA-Z0-9_-]+\/respond$/,
  /^\/api\/v1\/skills\/imports(?:\/chunks)?(?:\/[a-zA-Z0-9_-]+)?(?:\/merge)?$/,
  /^\/api\/v1\/knowledge\/(documents|bases|search)$/,
  /^\/api\/v1\/memory\/(remember|nodes|link|consolidate)$/,
  /^\/api\/v1\/media\/(?:assets\/(?:import-result|upload)|jobs(?:\/[a-zA-Z0-9_-]+\/(?:cancel|reconcile))?|graph\/execute|exports)$/,
  /^\/api\/v1\/workspace\/(bind|rebind|file|file\/create|folder\/create|file\/trash|file\/move|file\/copy|search|search\/cancel)$/
]

/** Conversation execution uses server-side workspace paths, never the local IDE root. */
export function remoteRequestError(mode: 'embedded' | 'remote', method: string, path: string, _body?: unknown): string | null {
  if (mode !== 'remote') return null
  const pathname = normalizeEnginePath(path).split('?')[0]
  // Plugin management always executes on the authenticated engine, including
  // import paths, tests and revisions. Renderer-local paths are never resolved.
  if (pathname === '/api/v1/plugins') return method === 'GET' || method === 'POST' ? null : tMain('engineProto.pluginMethodUnsupported')
  if (pathname.startsWith('/api/v1/plugins/')) {
    if (pathname === '/api/v1/plugins/runtime/changes') return method === 'GET' ? null : tMain('engineProto.pluginChangesGet')
    if (pathname === '/api/v1/plugins/runtime/events') return method === 'POST' ? null : tMain('engineProto.pluginEventsPost')
    if (pathname === '/api/v1/plugins/runtime/host-events') return method === 'GET' ? null : tMain('engineProto.pluginHostEventsGet')
    if (pathname === '/api/v1/plugins/runtime/background') return method === 'GET' ? null : tMain('engineProto.pluginBackgroundGet')
    if (pathname === '/api/v1/plugins/runtime/diagnostics') return method === 'GET' ? null : tMain('engineProto.pluginDiagnosticsGet')
    if (pathname === '/api/v1/plugins/project/capabilities') return method === 'GET' ? null : tMain('engineProto.pluginCapabilitiesGet')
    if (pathname === '/api/v1/plugins/market/sources') return method === 'GET' || method === 'PUT' ? null : tMain('engineProto.pluginMarketSources')
    if (pathname === '/api/v1/plugins/market/catalogue') return method === 'GET' ? null : tMain('engineProto.pluginMarketCatalogue')
    if (pathname === '/api/v1/plugins/market/preview') return method === 'POST' ? null : tMain('engineProto.pluginMarketPreview')
    if (/^\/api\/v1\/plugins\/[a-z0-9][a-z0-9-]{0,47}\/export$/.test(pathname)) return method === 'GET' ? null : tMain('engineProto.pluginExportGet')
    if (/^\/api\/v1\/plugins\/[a-z0-9][a-z0-9-]{0,47}\/rollback$/.test(pathname)) return method === 'POST' ? null : tMain('engineProto.pluginRollbackPost')
    if (/^\/api\/v1\/plugins\/[a-z0-9][a-z0-9-]{0,47}\/diagnostics\/reset$/.test(pathname)) return method === 'POST' ? null : tMain('engineProto.pluginDiagResetPost')
    if (/^\/api\/v1\/plugins\/[a-z0-9][a-z0-9-]{0,47}\/connectors\/[a-z][a-z0-9-]{0,47}\/secret$/.test(pathname)) return ['GET', 'PUT', 'DELETE'].includes(method) ? null : tMain('engineProto.pluginConnectorSecret')
    if (/^\/api\/v1\/plugins\/[a-z0-9][a-z0-9-]{0,47}\/agent-tools$/.test(pathname)) return method === 'GET' || method === 'PUT' ? null : tMain('engineProto.pluginAgentTools')
    if (/^\/api\/v1\/plugins\/(?:[a-z0-9][a-z0-9-]{0,47}|dev\/[a-zA-Z0-9_-]+)\/agents\/[a-zA-Z0-9_-]+\/respond$/.test(pathname)) return method === 'POST' ? null : tMain('engineProto.pluginAgentRespond')
    if (/^\/api\/v1\/plugins\/[a-z0-9][a-z0-9-]{0,47}\/settings$/.test(pathname)) return method === 'GET' || method === 'PUT' ? null : tMain('engineProto.pluginSettings')
    if (/^\/api\/v1\/plugins\/[a-z0-9][a-z0-9-]{0,47}\/permissions$/.test(pathname)) return method === 'PUT' ? null : tMain('engineProto.pluginPermissionsPut')
    if (/^\/api\/v1\/plugins\/[a-z0-9][a-z0-9-]{0,47}\/permissions\/session$/.test(pathname)) return method === 'POST' ? null : tMain('engineProto.pluginSessionPermPost')
    if (/^\/api\/v1\/plugins\/dev(?:\/|$)/.test(pathname)) {
      if (/^\/api\/v1\/plugins\/dev\/[a-zA-Z0-9_-]+\/agent-tools$/.test(pathname)) return method === 'GET' || method === 'PUT' ? null : tMain('engineProto.devPluginAgentTools')
      if (/^\/api\/v1\/plugins\/dev\/[a-zA-Z0-9_-]+\/permissions$/.test(pathname)) return method === 'PUT' ? null : tMain('engineProto.devPluginPermissionsPut')
      if (/^\/api\/v1\/plugins\/dev\/[a-zA-Z0-9_-]+\/events$/.test(pathname)) return method === 'GET' ? null : tMain('engineProto.devPluginEventsGet')
      return method === 'POST' && (pathname === '/api/v1/plugins/dev/open' || /^\/api\/v1\/plugins\/dev\/[a-zA-Z0-9_-]+\/(?:refresh|invoke|close|capabilities\/(?:invoke|stream))$/.test(pathname)) ? null : tMain('engineProto.devPluginUnsupported')
    }
    if (/^\/api\/v1\/plugins\/[a-z0-9][a-z0-9-]{0,47}\/capabilities\/(?:invoke|stream)$/.test(pathname)) return method === 'POST' ? null : tMain('engineProto.pluginCapabilityPost')
    if (pathname === '/api/v1/plugins/imports/preview-batch') return method === 'POST' ? null : tMain('engineProto.pluginBatchPreviewPost')
    if (/^\/api\/v1\/plugins\/runtime\/apps(?:\/|$)/.test(pathname)) {
      return (method === 'GET' && (/^\/api\/v1\/plugins\/runtime\/apps\/[a-z0-9][a-z0-9-]{0,47}$/.test(pathname) || /^\/api\/v1\/plugins\/runtime\/apps\/[a-z0-9][a-z0-9-]{0,47}\/documents\/(?:(?:fence--|tool-renderer--)?[a-z][a-z0-9-]{0,47})$/.test(pathname)))
        || (method === 'POST' && /^\/api\/v1\/plugins\/runtime\/apps\/[a-z0-9][a-z0-9-]{0,47}\/invoke$/.test(pathname)) ? null : tMain('engineProto.pluginRuntimeUnsupported')
    }
    // Project templates use a separate namespace, preserving existing plugin IDs.
    if (/^\/api\/v1\/plugins\/project\/templates(?:\/|$)/.test(pathname)) {
      return method === 'GET' && /^\/api\/v1\/plugins\/project\/templates(?:\/[a-z0-9][a-z0-9-]{0,47})?$/.test(pathname) ? null : tMain('engineProto.pluginTemplateUnsupported')
    }
    if (/^\/api\/v1\/plugins\/project\/exports(?:\/|$)/.test(pathname)) {
      return method === 'GET' && /^\/api\/v1\/plugins\/project\/exports\/[a-z0-9][a-z0-9-]{0,47}$/.test(pathname) ? null : tMain('engineProto.pluginExportUnsupported')
    }
    const supported = (method === 'GET' && (/^\/api\/v1\/plugins\/[a-z0-9][a-z0-9-]{0,47}$/.test(pathname) || /^\/api\/v1\/plugins\/imports\/[a-zA-Z0-9_-]+$/.test(pathname)))
      || (method === 'POST' && (/^\/api\/v1\/plugins\/[a-z0-9][a-z0-9-]{0,47}\/(publish|test)$/.test(pathname) || ['/api/v1/plugins/imports/preview', '/api/v1/plugins/imports/preview-batch'].includes(pathname) || /^\/api\/v1\/plugins\/imports\/[a-zA-Z0-9_-]+\/install$/.test(pathname)))
      || (['PUT', 'PATCH', 'DELETE'].includes(method) && /^\/api\/v1\/plugins\/[a-z0-9][a-z0-9-]{0,47}$/.test(pathname))
      || (method === 'DELETE' && /^\/api\/v1\/plugins\/imports\/[a-zA-Z0-9_-]+$/.test(pathname))
    return supported ? null : tMain('engineProto.pluginUnsupported')
  }
  // Reserved automation endpoints must not fall through as a generic job ID.
  if (/^\/api\/v1\/cron\/(?:capabilities|preview|notifications|runs|runtime|events)(?:\/|$)/.test(pathname)) {
    const supported = method === 'GET' && (
      /^\/api\/v1\/cron\/(?:capabilities|notifications|events)$/.test(pathname)
      || pathname === '/api/v1/cron/runtime/status'
      || /^\/api\/v1\/cron\/runs\/[a-zA-Z0-9_-]+$/.test(pathname)
    ) || method === 'POST' && (
      pathname === '/api/v1/cron/preview'
      || pathname === '/api/v1/cron/runtime/nudge'
      || /^\/api\/v1\/cron\/runs\/[a-zA-Z0-9_-]+\/(?:cancel|archive|unarchive|cleanup-worktree)$/.test(pathname)
      || pathname === '/api/v1/cron/notifications/read-all'
      || /^\/api\/v1\/cron\/notifications\/[a-zA-Z0-9_-]+\/read$/.test(pathname)
    )
    return supported ? null : tMain('engineProto.automationUnsupported')
  }
  if (method === 'GET' && REMOTE_READ_ROUTES.some(route => route.test(pathname))) return null
  if (method === 'POST' && REMOTE_CHAT_ROUTES.some(route => route.test(pathname))) return null
  // Settings are read-only from the remote desktop protocol. Provider/model
  // capabilities are not constrained by a client-side global concurrency knob.
  if (pathname === '/api/v1/settings') {
    return method === 'GET' ? null : tMain('engineProto.remoteSettingsReadOnly')
  }
  // Custom agents are tenant-scoped engine records, with a narrow CRUD API.
  if (method === 'POST' && pathname === '/api/v1/agents') return null
  if ((method === 'PUT' || method === 'DELETE') && /^\/api\/v1\/agents\/[a-zA-Z0-9_-]+$/.test(pathname)) return null
  if (method === 'POST' && /^\/api\/v1\/(mcp\/servers|mcp\/config\/import|skills)$/.test(pathname)) return null
  if (method === 'POST' && pathname === '/api/v1/git/action') return null
  if (method === 'POST' && pathname === '/api/v1/cron/preview') return null
  if (method === 'POST' && pathname === '/api/v1/cron/runtime/nudge') return null
  if (method === 'POST' && /^\/api\/v1\/cron\/runs\/[a-zA-Z0-9_-]+\/(?:cancel|archive|unarchive|cleanup-worktree)$/.test(pathname)) return null
  if (method === 'POST' && pathname === '/api/v1/cron/notifications/read-all') return null
  if (method === 'POST' && /^\/api\/v1\/cron\/notifications\/[a-zA-Z0-9_-]+\/read$/.test(pathname)) return null
  if (method === 'POST' && /^\/api\/v1\/(security\/(?:policies(?:\/reset)?|network-policy\/reset)|changes\/(keep-all|keep-many)|codegraph\/(?:index|activate|auto|sync)|lsp\/diagnose)$/.test(pathname)) return null
  if (method === 'POST' && pathname === '/api/v1/lsp/request') return null
  if (method === 'PUT' && /^\/api\/v1\/(knowledge\/(documents|bases)\/[a-zA-Z0-9_-]+|mcp\/servers\/[a-zA-Z0-9_-]+)$/.test(pathname)) return null
  if (method === 'POST' && /^\/api\/v1\/memory\/nodes\/[a-zA-Z0-9_.:-]+\/promote$/.test(pathname)) return null
  if (method === 'PUT' && /^\/api\/v1\/memory\/(settings|[a-zA-Z0-9_.:-]+)$/.test(pathname)) return null
  if (method === 'PUT' && /^\/api\/v1\/cron\/[a-zA-Z0-9_-]+$/.test(pathname)) return null
  if (method === 'PATCH' && /^\/api\/v1\/(mcp\/servers|skills)\/[a-zA-Z0-9_-]+$/.test(pathname)) return null
  if (method === 'PATCH' && /^\/api\/v1\/security\/policies\/[0-9]+$/.test(pathname)) return null
  if (method === 'PUT' && /^\/api\/v1\/security\/(mode|network-policy|guardian)$/.test(pathname)) return null
  if (method === 'PUT' && /^\/api\/v1\/security\/policies\/[0-9]+$/.test(pathname)) return null
  if (method === 'DELETE' && /^\/api\/v1\/(knowledge\/(documents|bases)|mcp\/servers|skills)\/[a-zA-Z0-9_-]+$/.test(pathname)) return null
  if (method === 'DELETE' && /^\/api\/v1\/memory\/[a-zA-Z0-9_.:-]+$/.test(pathname)) return null
  if (method === 'DELETE' && /^\/api\/v1\/cron\/[a-zA-Z0-9_-]+(?:\/memory)?$/.test(pathname)) return null
  if (method === 'DELETE' && /^\/api\/v1\/(?:models\/(?!capability-defs$|detect-capabilities$)[a-zA-Z0-9_.-]+|skills\/imports\/[a-zA-Z0-9_.-]+|security\/policies\/[0-9]+)$/.test(pathname)) return null
  if (method === 'DELETE' && /^\/api\/v1\/(?:terminal|command-jobs)\/[a-zA-Z0-9_-]+$/.test(pathname)) return null
  if (method === 'DELETE' && pathname === '/api/v1/lsp/session') return null
  // Conversation deletion mutates engine-owned records but never touches the
  // IDE's local workspace, so it is safe and supported for remote engines.
  if (
    method === 'DELETE' &&
    (
      pathname === '/api/v1/conversation/history' ||
      /^\/api\/v1\/conversation\/(turns|messages)\/[a-zA-Z0-9_-]+$/.test(pathname) ||
      /^\/api\/v1\/sessions\/[a-zA-Z0-9_-]+$/.test(pathname)
    )
  ) return null
  // Truncation only removes engine-owned conversation rows. It is the remote
  // counterpart of retrying a turn; no local workspace path is resolved here.
  if (method === 'POST' && pathname === '/api/v1/conversation/truncate') return null
  if (method === 'POST' && pathname === '/api/v1/conversation/rollback') return null
  if (method === 'POST' && pathname === '/api/v1/conversation/fork') return null
  // Change snapshots are stored by the engine. A remote revert therefore
  // operates on the remote engine workspace and does not require a local path.
  if (method === 'POST' && /^\/api\/v1\/changes\/revert-(?:preview|batch)$/.test(pathname)) return null
  if (method === 'PUT' && /^\/api\/v1\/models\/(?!capability-defs$|detect-capabilities$)[a-zA-Z0-9_-]+$/.test(pathname)) return null
  if (method === 'PUT' && pathname === '/api/v1/media/graph') return null
  // Peer mesh local control endpoints are authenticated on the engine and never
  // resolve renderer-local filesystem paths directly.
  if (
    /^\/api\/v1\/mesh\/local(?:\/[a-zA-Z0-9_.:-]+)*$/.test(pathname) &&
    ['GET', 'POST', 'PATCH', 'DELETE'].includes(method)
  ) return null
  return tMain('engineProto.remoteEndpointUnsupported')
}

/** Reject client-local absolute paths before they can reach a remote engine. */
export function remoteWorkspacePathError(mode: 'embedded' | 'remote', method: string, path: string, body: unknown): string | null {
  if (mode !== 'remote' || method !== 'POST') return null
  const pathname = normalizeEnginePath(path).split('?')[0]
  // Remote uploads belong to the next-turn channel. Never forward local attachment records here.
  if (REMOTE_STEER_ROUTE.test(pathname)) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !['message', 'clientMessageId', 'expectedRunId'].includes(key)) ||
      Object.values(body).some(value => typeof value !== 'string')) return tMain('engineProto.remoteSteerTextOnly')
    return null
  }
  if (!/^\/api\/v1\/workspace\/(?:file|file\/create|folder\/create|file\/trash|file\/move|file\/copy)$/.test(pathname)) return null
  if (!body || typeof body !== 'object' || Array.isArray(body)) return tMain('engineProto.remoteMissingRelPath')
  const record = body as Record<string, unknown>
  const fields = ['path', 'srcPath', 'destPath']
  for (const field of fields) {
    const value = record[field]
    if (value === undefined) continue
    if (typeof value !== 'string' || !value.trim()) return tMain('engineProto.remoteInvalidPath')
    const normalized = value.replace(/\\/g, '/')
    if (hasEncodedPathTraversal(value) || /^(?:[A-Za-z]:\/|\/\/|\/)/.test(normalized) || normalized.split('/').some(segment => segment === '..')) {
      return tMain('engineProto.remoteNoAbsolutePath')
    }
  }
  return null
}

/** Used by both ordinary requests and every SSE method, including resume. */
export function engineHeaders(instanceToken: string, _toolProfile?: string): Record<string, string> {
  return {
    ...toolProfileHeaders(),
    ...(instanceToken ? { 'X-Aether-Instance-Token': instanceToken } : {})
  }
}

/** A renderer cannot introduce arbitrary transport headers through this opt-in. */
export function subagentProtocolHeaders(version: unknown): Record<string, string> {
  if (version === undefined) return {}
  if (version !== 2) throw new Error(tMain('engineProto.invalidSubagentProto'))
  return { 'X-Aether-Subagent-Protocol': '2' }
}

export function normalizeEnginePath(path: string): string {
  const trimmed = path.startsWith('/') ? path : `/${path}`
  if (/^\/(health|meta|metrics|openapi\.json|auth)(\/|$)/.test(trimmed)) return trimmed
  if (/^\/api\/v1(\/|$)/.test(trimmed)) return trimmed
  return `/api/v1${trimmed}`
}

/** Resolve dot segments exactly as fetch does before guarding credential-returning routes. */
export function isAccountRequestPath(path: string): boolean {
  const resolved = new URL(normalizeEnginePath(path), 'http://engine.invalid').pathname
  try { return /^\/auth(?:\/|$)/.test(decodeURIComponent(resolved)) } catch { return true }
}

export function isChatSubmission(method: string, url: string, baseUrl: string, body: unknown): boolean {
  const chat = method === 'POST' && new URL(url).pathname === new URL(`${baseUrl}/api/v1/chat`).pathname
  if (!chat && body && typeof body === 'object') {
    if ('imageEditBase' in body && body.imageEditBase !== undefined) throw new Error(tMain('engineProto.imageEditBaseNewMsgOnly'))
    if ('mediaTurnOverrides' in body && body.mediaTurnOverrides !== undefined) throw new Error(tMain('engineProto.mediaTurnNewMsgOnly'))
    if ('directMedia' in body && body.directMedia !== undefined) throw new Error(tMain('engineProto.directMediaNewMsgOnly'))
  }
  return chat
}

