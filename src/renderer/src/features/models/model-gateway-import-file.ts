import { CODEX_MODEL_CATALOG_MAX_BYTES, readCodexModelCatalog, readCodexModelCatalogReference } from '@shared/codex-model-catalog'
import type { CodexCatalogLookup } from '@shared/model-catalog-import'
import { MODEL_GATEWAY_FILE_LIMIT_BYTES } from '@renderer/core/engine/model-gateway-import'
import { t } from '@renderer/core/i18n'

export interface ModelGatewayImportFile {
  fileName: string
  text?: string
  error?: string
  reading?: boolean
  catalog?: CodexCatalogLookup & { name: string }
}

export async function readGatewayImportFile(file: File): Promise<ModelGatewayImportFile> {
  const selected: ModelGatewayImportFile = { fileName: file.name }
  if (file.size > MODEL_GATEWAY_FILE_LIMIT_BYTES) return { ...selected, error: t('models.importFile.tooLarge') }
  try { selected.text = await file.text() } catch { return { ...selected, error: t('models.importFile.readFailed') } }
  if (!/\.toml$/i.test(file.name) || !selected.text.trim()) return selected
  let ref: string | undefined
  try { ref = readCodexModelCatalogReference(selected.text) }
  catch (cause) { return { ...selected, error: cause instanceof Error ? cause.message : t('models.importFile.invalidToml') } }
  if (!ref) return selected
  const name = ref.split(/[\\/]/).pop() || t('models.importFile.defaultCatalogName')
  try { selected.catalog = { ...await window.aether.modelImport.readCodexCatalog(file, ref), name } }
  catch { selected.catalog = { status: 'choose', name, message: t('models.importFile.catalogReadFailed') } }
  return selected
}

/** A user may explicitly pick a catalog outside the config directory. Keep no path grant. */
export async function readPickedModelCatalog(file: File): Promise<NonNullable<ModelGatewayImportFile['catalog']>> {
  const name = file.name
  if (!/\.json$/i.test(name) || file.size > CODEX_MODEL_CATALOG_MAX_BYTES) return { status: 'choose', name, message: t('models.importFile.catalogTooLarge') }
  try { return { status: 'loaded', name, models: readCodexModelCatalog(await file.text()) } }
  catch { return { status: 'choose', name, message: t('models.importFile.invalidCatalog') } }
}
