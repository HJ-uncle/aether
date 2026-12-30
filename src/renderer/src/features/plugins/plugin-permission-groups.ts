import { t } from '@renderer/core/i18n'

export type PermissionRiskBucket = 'low-read' | 'ui-interaction' | 'data-write' | 'ai-background'

export interface PermissionBucketMeta {
  id: PermissionRiskBucket
  readonly title: string
  readonly description: string
  defaultChecked: boolean
  tone: 'safe' | 'neutral' | 'warn' | 'high'
}

export const PERMISSION_RISK_BUCKETS: readonly PermissionBucketMeta[] = [
  {
    id: 'low-read',
    get title(): string { return t('plugins.permissionGroups.bucket.lowRead.title') },
    get description(): string { return t('plugins.permissionGroups.bucket.lowRead.description') },
    defaultChecked: true,
    tone: 'safe',
  },
  {
    id: 'ui-interaction',
    get title(): string { return t('plugins.permissionGroups.bucket.uiInteraction.title') },
    get description(): string { return t('plugins.permissionGroups.bucket.uiInteraction.description') },
    defaultChecked: true,
    tone: 'neutral',
  },
  {
    id: 'data-write',
    get title(): string { return t('plugins.permissionGroups.bucket.dataWrite.title') },
    get description(): string { return t('plugins.permissionGroups.bucket.dataWrite.description') },
    defaultChecked: false,
    tone: 'warn',
  },
  {
    id: 'ai-background',
    get title(): string { return t('plugins.permissionGroups.bucket.aiBackground.title') },
    get description(): string { return t('plugins.permissionGroups.bucket.aiBackground.description') },
    defaultChecked: false,
    tone: 'high',
  },
] as const

const CAPABILITY_BUCKET: Record<string, PermissionRiskBucket> = {
  'workspace.read': 'low-read',
  'session.read': 'low-read',
  'skills.read': 'low-read',
  'models.read': 'low-read',
  'agents.read': 'low-read',
  'mcp.read': 'low-read',
  'knowledge.read': 'low-read',
  'settings.read': 'low-read',
  'ui.dialogs': 'ui-interaction',
  'ui.notifications': 'ui-interaction',
  'ui.clipboard': 'ui-interaction',
  'ui.editor': 'ui-interaction',
  'ui.composer': 'ui-interaction',
  'workspace.write': 'data-write',
  'knowledge.write': 'data-write',
  'settings.write': 'data-write',
  'mcp.invoke': 'data-write',
  'ai.run': 'ai-background',
  'agents.manage': 'ai-background',
  'engine.tools': 'ai-background',
  'events.subscribe': 'ai-background',
  'background.run': 'ai-background',
}

const KNOWN_CAPABILITY_IDS = new Set([
  'workspace.read',
  'workspace.write',
  'session.read',
  'skills.read',
  'models.read',
  'agents.read',
  'agents.manage',
  'engine.tools',
  'ai.run',
  'mcp.read',
  'mcp.invoke',
  'knowledge.read',
  'knowledge.write',
  'settings.read',
  'settings.write',
  'ui.dialogs',
  'ui.notifications',
  'ui.clipboard',
  'ui.editor',
  'ui.composer',
  'events.subscribe',
  'background.run',
])

export function permissionBucketOf(capabilityId: string): PermissionRiskBucket {
  return CAPABILITY_BUCKET[capabilityId] ?? 'data-write'
}

export function permissionLabelOf(capabilityId: string): { title: string; summary: string } {
  if (!KNOWN_CAPABILITY_IDS.has(capabilityId)) {
    return { title: capabilityId, summary: t('plugins.permissionGroups.cap.fallbackSummary') }
  }
  return {
    title: t(`plugins.permissionGroups.cap.${capabilityId}.title`),
    summary: t(`plugins.permissionGroups.cap.${capabilityId}.summary`),
  }
}

/** Default checked capabilities for a fresh install: only low-read and ui-interaction buckets. */
export function defaultImportPermissions(requested: readonly string[]): string[] {
  return requested.filter(cap => {
    const bucket = permissionBucketOf(cap)
    return bucket === 'low-read' || bucket === 'ui-interaction'
  })
}

export function groupCapabilitiesByRisk(capabilities: readonly string[]): Array<{ bucket: PermissionBucketMeta; items: string[] }> {
  const map = new Map<PermissionRiskBucket, string[]>()
  for (const cap of capabilities) {
    const bucket = permissionBucketOf(cap)
    const list = map.get(bucket) ?? []
    list.push(cap)
    map.set(bucket, list)
  }
  return PERMISSION_RISK_BUCKETS
    .map(bucket => ({ bucket, items: map.get(bucket.id) ?? [] }))
    .filter(group => group.items.length > 0)
}
