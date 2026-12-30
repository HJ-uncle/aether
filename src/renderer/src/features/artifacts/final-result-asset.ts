import { MAX_FINAL_RESULT_ASSET_BYTES, type FinalResultItem } from '@shared/final-result'
import { t } from '@renderer/core/i18n'
import { finalResultText } from './final-result-text'

export { MAX_FINAL_RESULT_ASSET_BYTES }

export interface FinalResultAsset {
  bytes: ArrayBuffer
  text?: string
  mimeType: string
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Preview and download use the same verified bytes. A mutable path, a partial
 * response or even an asset with the wrong hash must never replace a delivery. */
export async function decodeFinalResultAsset(value: unknown, item: FinalResultItem): Promise<FinalResultAsset> {
  if (!Number.isSafeInteger(item.size) || item.size < 0) throw new Error(t('artifacts.asset.invalidSize'))
  if (item.size > MAX_FINAL_RESULT_ASSET_BYTES) throw new Error(t('artifacts.asset.exceedsLimit'))
  if (!record(value) || typeof value.content !== 'string' || typeof value.isBinary !== 'boolean' ||
    value.tooLarge !== false || value.truncated !== false || value.totalSize !== item.size ||
    value.mimeType !== item.mimeType || !['base64', 'utf8'].includes(String(value.encoding))) {
    throw new Error(t('artifacts.asset.incompleteOrMismatch'))
  }
  let bytes: Uint8Array<ArrayBuffer>
  if (value.encoding === 'base64') {
    const expectedLength = Math.ceil(item.size / 3) * 4
    const padding = (3 - item.size % 3) % 3
    const bodyLength = value.content.length - padding
    if (value.content.length !== expectedLength || /[^A-Za-z0-9+/]/.test(value.content.slice(0, bodyLength)) || value.content.slice(bodyLength) !== '='.repeat(padding)) {
      throw new Error(t('artifacts.asset.invalidEncoding'))
    }
    const binary = atob(value.content)
    bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  } else {
    if (value.isBinary || value.content.length > MAX_FINAL_RESULT_ASSET_BYTES) throw new Error(t('artifacts.asset.invalidEncoding'))
    bytes = new TextEncoder().encode(value.content)
  }
  if (bytes.byteLength !== item.size) throw new Error(t('artifacts.asset.sizeMismatch'))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
  if (sha256 !== item.sha256.replace(/^sha256:/i, '').toLowerCase()) throw new Error(t('artifacts.asset.checksumFailed'))
  let text: string | undefined
  if (!value.isBinary) {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    catch { throw new Error(t('artifacts.asset.invalidTextEncoding')) }
  } else text = finalResultText(bytes, item)
  return { bytes: bytes.buffer, text, mimeType: item.mimeType }
}
