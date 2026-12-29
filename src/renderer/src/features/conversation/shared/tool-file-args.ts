import { t } from '@renderer/core/i18n'

/** Batch labels describe a group; they must never become a single-file open target. */
export function batchFileSummary(args: Record<string, unknown>): string | null {
  const paths: string[] = []
  if (Array.isArray(args.files)) {
    if (args.files.length === 0 || args.files.length > 16) return null
    for (const file of args.files) {
      if (!file || typeof file !== 'object' || Array.isArray(file)) return null
      const value = (file as Record<string, unknown>).path
      if (typeof value !== 'string' || !value.trim()) return null
      paths.push(value.trim())
    }
  } else if (Array.isArray(args.paths)) {
    if (args.paths.length === 0 || args.paths.length > 200) return null
    for (const value of args.paths) {
      if (typeof value !== 'string' || !value.trim()) return null
      paths.push(value.trim())
    }
  } else {
    return null
  }
  const name = paths[0].replace(/\\/g, '/').split('/').filter(Boolean).at(-1)?.replace(/\s+/g, ' ') ?? t('conversation.s2.toolFile.defaultFile')
  const shortName = name.length > 72 ? `${name.slice(0, 71)}…` : name
  return paths.length === 1
    ? t('conversation.s2.toolFile.singleFileSummary', { name: shortName })
    : t('conversation.s2.toolFile.multiFileSummary', { name: shortName, count: paths.length })
}
