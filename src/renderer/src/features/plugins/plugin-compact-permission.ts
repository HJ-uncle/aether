import { t } from '@renderer/core/i18n'
import type { PendingInteraction } from '../../core/engine/pending'
import type { PermissionPresentation, PermissionValueNode } from '../interactions/permission-presentation'
import { permissionValueNode } from '../interactions/permission-value-tree'

// Protocol literals emitted by the engine approval message; kept verbatim for regex parsing.
const PROTOCOL_ACTION_TITLES = { plugin_create: '创建插件', plugin_update: '编辑插件', plugin_publish: '发布插件', plugin_set_enabled: '启停插件' } as const
type Action = keyof typeof PROTOCOL_ACTION_TITLES

function actionTitle(action: Action): string {
  switch (action) {
    case 'plugin_create': return t('plugins.compactPermission.action.create')
    case 'plugin_update': return t('plugins.compactPermission.action.update')
    case 'plugin_publish': return t('plugins.compactPermission.action.publish')
    case 'plugin_set_enabled': return t('plugins.compactPermission.action.setEnabled')
  }
}
type Data = Record<string, unknown>
const record = (value: unknown): Data | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined
const text = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim())
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const digest = (value: unknown): Data | undefined => {
  const item = record(value)
  return item && count(item.bytes) && typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256) ? item : undefined
}

/** Compact previews describe the sealed operation; displayed arguments are never used to execute it. */
export function compactPluginPermission(pending: PendingInteraction, base: PermissionPresentation): PermissionPresentation | undefined {
  if (!Object.hasOwn(PROTOCOL_ACTION_TITLES, pending.toolName)) return undefined
  const action = pending.toolName as Action
  const reason = pending.question.trim().replace(/^安全策略拦截了此操作，是否允许执行？\r?\n原因：/, '')
  const match = new RegExp(`^${PROTOCOL_ACTION_TITLES[action]}确认\\r?\\n\\r?\\n([\\s\\S]+)\\r?\\n\\r?\\n确认后执行以上操作。$`).exec(reason)
  if (!match) return undefined
  let value: Data | undefined
  try { value = record(JSON.parse(match[1])) } catch { return undefined }
  if (!value || value.action !== action || !text(value.id) || Object.hasOwn(value, 'input')) return undefined
  if (value.name !== undefined && !text(value.name) || value.version !== undefined && !text(value.version)) return undefined
  if (['plugin_update', 'plugin_publish'].includes(action) && (!count(value.expectedRevision) || value.expectedRevision < 1)) return undefined
  if (action === 'plugin_set_enabled' && typeof value.enabled !== 'boolean') return undefined
  const title = action === 'plugin_set_enabled' ? value.enabled ? t('plugins.compactPermission.action.enable') : t('plugins.compactPermission.action.disable') : actionTitle(action)
  const result: PermissionPresentation = { ...base, kind: 'plugin', title, confirmLabel: title, destructive: false,
    summary: text(value.name) ? value.name : value.id, fields: [], sections: [] }
  if (text(value.version)) result.fields.push({ label: t('plugins.common.version'), value: value.version })
  const facts = [{ label: t('plugins.compactPermission.field.pluginId'), value: value.id }]
  if (count(value.expectedRevision)) facts.push({ label: t('plugins.compactPermission.field.currentRevision'), value: String(value.expectedRevision) })
  if (action === 'plugin_publish' || action === 'plugin_set_enabled') {
    result.reason = action === 'plugin_publish' ? t('plugins.compactPermission.reason.publish') : value.enabled ? t('plugins.compactPermission.reason.enable') : t('plugins.compactPermission.reason.disable')
  } else {
    const changes = record(value.changes)
    if (!changes || !count(changes.added) || !count(changes.modified) || !count(changes.deleted) ||
      !count(value.changedFileCount) || value.changedFileCount !== changes.added + changes.modified + changes.deleted ||
      !count(value.omittedFileChanges) || typeof value.fileListComplete !== 'boolean') return undefined
    const files = value.files === undefined ? [] : value.files
    if (!Array.isArray(files) || files.length + value.omittedFileChanges !== value.changedFileCount ||
      value.fileListComplete !== (value.omittedFileChanges === 0)) return undefined
    const nodes: PermissionValueNode[] = []
    const entries: string[] = []
    const paths = new Set<string>()
    const observed = { added: 0, modified: 0, deleted: 0 }
    for (const item of files) {
      const file = record(item)
      if (!file || !text(file.path) || paths.has(file.path) || !['added', 'modified', 'deleted'].includes(String(file.change))) return undefined
      paths.add(file.path)
      const change = file.change as keyof typeof observed
      observed[change]++
      const before = digest(file.before), after = digest(file.after)
      if (change !== 'added' && !before || change !== 'deleted' && !after || change === 'added' && file.before !== undefined || change === 'deleted' && file.after !== undefined) return undefined
      const label = { added: t('plugins.compactPermission.change.added'), modified: t('plugins.compactPermission.change.modified'), deleted: t('plugins.compactPermission.change.deleted') }[change]
      entries.push(before && after
        ? t('plugins.compactPermission.entry.modified', { label, path: file.path, beforeBytes: String(before.bytes), afterBytes: String(after.bytes) })
        : t('plugins.compactPermission.entry.single', { label, path: file.path, bytes: String((after ?? before)!.bytes) }))
      nodes.push(permissionValueNode(file.path, {
        [t('plugins.compactPermission.tree.change')]: label,
        ...(before ? { [t('plugins.compactPermission.tree.beforeBytes')]: before.bytes, [t('plugins.compactPermission.tree.beforeSha256')]: before.sha256 } : {}),
        ...(after ? { [t('plugins.compactPermission.tree.afterBytes')]: after.bytes, [t('plugins.compactPermission.tree.afterSha256')]: after.sha256 } : {})
      }))
    }
    if (Object.entries(observed).some(([key, total]) => total > Number(changes[key]) || value!.fileListComplete && total !== changes[key])) return undefined
    result.reason = t('plugins.compactPermission.reason.changes', { added: Number(changes.added), modified: Number(changes.modified), deleted: Number(changes.deleted) })
    if (count(value.fileCount)) facts.push({ label: t('plugins.compactPermission.field.updatedFileCount'), value: String(value.fileCount) })
    if (count(value.totalBytes)) facts.push({ label: t('plugins.compactPermission.field.updatedSize'), value: t('plugins.compactPermission.field.updatedSizeValue', { bytes: Number(value.totalBytes) }) })
    result.sections.push({ id: 'plugin-file-changes', label: t('plugins.compactPermission.section.fileChanges'), items: entries,
      ...(value.omittedFileChanges > 0 ? { text: t('plugins.compactPermission.section.omittedChanges', { count: Number(value.omittedFileChanges) }) } : nodes.length ? {} : { text: t('plugins.compactPermission.section.noChanges') }) })
    if (nodes.length) result.sections.push({ id: 'plugin-content-digests', label: t('plugins.compactPermission.section.contentDigests'), tree: nodes })
    const manifest = record(value.manifest), before = digest(manifest?.before), after = digest(manifest?.after)
    if (manifest && after && Array.isArray(manifest.changedFields) && manifest.changedFields.every(text)) {
      result.sections.push({ id: 'plugin-manifest-changes', label: t('plugins.compactPermission.section.manifestChanges'),
        items: manifest.changedFields as string[], facts: [
          ...(before ? [{ label: t('plugins.compactPermission.field.beforeSha256'), value: String(before.sha256) }] : []),
          { label: t('plugins.compactPermission.field.afterSha256'), value: String(after.sha256) }
        ] })
    }
  }
  result.sections.push({ id: 'plugin-details', label: t('plugins.compactPermission.section.details'), facts })
  return result
}
