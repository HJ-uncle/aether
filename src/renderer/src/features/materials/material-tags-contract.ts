import { t } from '@renderer/core/i18n'

export const MATERIAL_TAG_MAX_LENGTH = 24
export const MATERIAL_MAX_TAGS_PER_CARD = 12
export type MaterialTagKey = string & { readonly __materialTagKey: unique symbol }
export interface MaterialTags {
  readonly revision: number
  readonly labels: readonly string[]
  readonly keys: readonly MaterialTagKey[]
}
export interface MaterialTagCatalogue {
  readonly [cardId: string]: MaterialTags
}
export interface MaterialTagRecord {
  readonly labels: readonly string[]
  readonly keys: readonly MaterialTagKey[]
}
export function materialTagKey(raw: string): MaterialTagKey {
  return raw.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase() as MaterialTagKey
}
export function normalizeMaterialTags(input: readonly string[]): MaterialTagRecord {
  const byKey = new Map<MaterialTagKey, string>()
  for (const raw of input) {
    if (typeof raw !== 'string') throw new Error(t('materials.tags.mustBeText'))
    const label = raw.normalize('NFKC').trim().replace(/\s+/gu, ' ')
    const key = materialTagKey(label)
    if (!key || [...label].length > MATERIAL_TAG_MAX_LENGTH || /[@\p{Cc}\p{Cf}]/u.test(label)) {
      throw new Error(t('materials.tags.lengthAndChars', { max: MATERIAL_TAG_MAX_LENGTH }))
    }
    if (!byKey.has(key)) byKey.set(key, label)
  }
  if (byKey.size > MATERIAL_MAX_TAGS_PER_CARD) throw new Error(t('materials.tags.maxCount', { max: MATERIAL_MAX_TAGS_PER_CARD }))
  const sorted = [...byKey].sort(([a], [b]) => a.localeCompare(b))
  return Object.freeze({ labels: Object.freeze(sorted.map(([, label]) => label)), keys: Object.freeze(sorted.map(([key]) => key)) })
}
