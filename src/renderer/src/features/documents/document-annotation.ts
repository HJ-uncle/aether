import { dispatchComposerQuote } from '@renderer/features/git/git-review'
import { t } from '@renderer/core/i18n'

export interface DocumentAnnotationInput {
  documentName: string
  kind?: string
  /** Optional page/sheet/section hint. */
  location?: string
  /** Selected text excerpt from the document (untrusted data, fenced as code). */
  excerpt?: string
  /** User's review/edit instruction for AI. */
  comment: string
}

/** Format a document preview annotation into concise Markdown for the active AI conversation. */
export function formatDocumentAnnotationForAi(input: DocumentAnnotationInput): string {
  const comment = input.comment.trim()
  if (!comment) return ''
  const name = input.documentName.trim() || t('documents.annotation.defaultName')
  const location = input.location?.trim()
  const header = location
    ? t('documents.annotation.headerWithLocation', { name, location })
    : t('documents.annotation.header', { name })
  const lines: string[] = [header]
  const excerpt = input.excerpt?.trim()
  if (excerpt) {
    const clipped = excerpt.split(/\r?\n/).slice(0, 8).join('\n').slice(0, 1200)
    lines.push('```text')
    lines.push(clipped)
    lines.push('```')
  }
  lines.push(t('documents.annotation.comment', { comment }))
  return lines.join('\n')
}

export function sendDocumentAnnotationToAi(input: DocumentAnnotationInput): boolean {
  const formatted = formatDocumentAnnotationForAi(input)
  if (!formatted) return false
  return dispatchComposerQuote(formatted)
}
