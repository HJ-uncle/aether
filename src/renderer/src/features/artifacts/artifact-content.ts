import type { FsFileContent } from '@shared/ipc'
import { t } from '@renderer/core/i18n'

export interface SessionArtifactContent {
  content: string | null
  isBinary?: boolean
  base64?: string
  bytes?: ArrayBuffer
  size?: number
  /** Window-bound aether-file:// URL for local audio/video; playback streams from disk with no size cap. */
  src?: string
  coverage: 'current' | 'partial' | 'receipt' | 'unavailable'
  notice: string
}

/** A write receipt describes a past version; it cannot certify the current file. */
export function sessionArtifactReadFailure(receipt: string | null, reason: unknown): SessionArtifactContent {
  const error = reason instanceof Error ? reason.message : String(reason)
  return receipt === null
    ? { content: null, coverage: 'unavailable', notice: error }
    : { content: receipt, coverage: 'receipt', notice: t('artifacts.content.readFailedReceipt', { error }) }
}

export function sessionArtifactReadResult(file: Pick<FsFileContent, 'content' | 'isBinary' | 'truncated' | 'tooLarge'> & Partial<Pick<FsFileContent, 'base64' | 'bytes' | 'size' | 'streamUrl'>>): SessionArtifactContent {
  if (file.streamUrl) return { content: null, isBinary: true, size: file.size, src: file.streamUrl, coverage: 'current', notice: '' }
  if (file.isBinary) return (file.base64 || file.bytes) && !file.tooLarge && !file.truncated
    ? { content: null, isBinary: true, base64: file.base64, bytes: file.bytes, size: file.size, coverage: 'current', notice: '' }
    : { content: null, isBinary: true, coverage: 'unavailable', notice: file.tooLarge ? t('artifacts.content.binaryTooLarge') : t('artifacts.content.incompleteRead') }
  if (typeof file.content !== 'string') return { content: null, coverage: 'unavailable', notice: t('artifacts.content.invalidContent') }
  if (file.tooLarge && !file.content) return { content: null, coverage: 'unavailable', notice: t('artifacts.content.tooLargeForPreview') }
  if (file.truncated || file.tooLarge) return { content: file.content, coverage: 'partial', notice: t('artifacts.content.partialNotice') }
  return { content: file.content, coverage: 'current', notice: '' }
}

export function sessionArtifactExportName(name: string, coverage: SessionArtifactContent['coverage']): string {
  return coverage === 'partial' ? `${name}.preview.txt` : coverage === 'receipt' ? `${name}.receipt.txt` : name
}

export function sessionArtifactSelectionQuote(name: string, path: string, selection: string, coverage?: SessionArtifactContent['coverage']): string {
  const source = coverage === 'receipt' ? t('artifacts.content.quoteSourceReceipt') : coverage === 'partial' ? t('artifacts.content.quoteSourcePartial') : t('artifacts.content.quoteSourcePreview')
  return `${t('artifacts.content.selectionQuoteHeader', { name, source, path })}\n${selection.split('\n').map(line => `> ${line}`).join('\n')}\n`
}
