import type { JSX, ReactNode } from 'react'
import type { ImageBatch, RootRun } from '@shared/root-run'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { sanitizeDiagnostic } from '@renderer/core/errors/issue-diagnostics'
import { t, useT } from '@renderer/core/i18n'
import { summarizeImageBatch } from './ImageBatchProgress'

function referenceProblem(code: unknown): string | undefined {
  switch (code) {
    case 'IMAGE_REFERENCE_UNAVAILABLE': return t('artifacts.image.referenceUnavailable')
    case 'IMAGE_REFERENCE_LIMIT': return t('artifacts.image.referenceLimit')
    case 'IMAGE_REFERENCE_FORMAT': return t('artifacts.image.referenceFormat')
    case 'IMAGE_REFERENCE_DIMENSIONS': return t('artifacts.image.referenceDimensions')
    case 'IMAGE_PREFLIGHT_FAILED': return t('artifacts.image.referenceCheck')
    default: return undefined
  }
}

// A failed preflight has no frame. Only the last image call matters: an earlier
// failure may already have been corrected without submitting a duplicate request.
export function imageGenerationNotice(batch: ImageBatch | undefined, run: RootRun | undefined, tools: readonly ToolActivity[]) {
  const direct = run?.requestConfig?.modelKind === 'image'
  const failure = direct && typeof run.error === 'object' ? run.error : undefined
  const last = !direct ? tools.findLast(tool => tool.name === 'generate_image') : undefined
  const problem = referenceProblem(failure?.code ?? (last?.state === 'error' ? last.metadata?.code : undefined))
  if (problem && (!batch || batch.frames.every(frame => frame.state === 'succeeded'))) {
    const detail = failure?.message || last?.result || last?.error
    return { text: `${problem} ${t('artifacts.image.notSent')}`, detail, restore: !batch, hideRegenerate: true }
  }
  if (!batch?.frames.some(frame => frame.state === 'failed' || frame.state === 'skipped' || frame.state === 'cancelled')) return
  const { stopped, isActive, done, total } = summarizeImageBatch(batch)
  if (isActive) return
  const uncertain = stopped.some(frame => frame.submission === 'unknown' || !frame.submission)
  const cancelled = stopped.some(frame => frame.state === 'cancelled') && !stopped.some(frame => frame.state === 'failed')
  const label = (frame: typeof stopped[number]) => frame.state === 'failed' ? t('artifacts.image.frameFailed', { index: frame.index })
    : frame.state === 'cancelled' ? t('artifacts.image.frameCancelled', { index: frame.index }) : t('artifacts.image.frameSkipped', { index: frame.index })
  const detail = stopped.map(frame => `${label(frame)}${frame.error ? `: ${frame.error}` : ''}`).join('\n')
  const text: string[] = []
  if (done) text.push(t('artifacts.image.partialCount', { done, total }))
  if (cancelled) text.push(t('artifacts.image.stopped'))
  else if (total === 1) text.push(t('artifacts.image.generationFailed'))
  else text.push(stopped.length > 3 ? t('artifacts.image.incompleteCount', { count: stopped.length }) : stopped.map(label).join(t('artifacts.common.commaSeparator')))
  if (uncertain) text.push(t('artifacts.image.unknownResult'))
  else if (!cancelled && stopped.every(frame => frame.submission === 'not_submitted')) text.push(t('artifacts.image.notSent'))
  else if (!cancelled) {
    const reason = stopped.find(frame => frame.state === 'failed' && frame.submission === 'submitted')?.error
    if (reason && reason.length <= 96 && !/[\\/\r\n]/.test(reason)) text.push(sanitizeDiagnostic(reason))
  }
  return { text: text.join(' '), detail, restore: !done && (direct || stopped.every(frame => frame.submission === 'not_submitted')), hideRegenerate: uncertain || done > 0 }
}

export function ImageGenerationNotice({ notice, children }: {
  notice: NonNullable<ReturnType<typeof imageGenerationNotice>>
  children?: ReactNode
}): JSX.Element {
  const t = useT()
  return <div className="work-image-notice">
    <span role="status" aria-label={t('artifacts.image.progressAria')}>{notice.text}</span>
    {notice.restore && children}
    {notice.detail && <details>
      <summary>{t('artifacts.image.details')}</summary>
      <div>{sanitizeDiagnostic(notice.detail)}</div>
    </details>}
  </div>
}
