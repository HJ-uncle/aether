import type { SubagentResultPage, SubagentRun } from '@shared/subagent'

import { t } from '../i18n'
const encoder = new TextEncoder()
const hashPattern = /^[a-f0-9]{64}$/

/** Integrity is independent of tool coverage and survives every preview limit. */
export function subagentResultPresentation(run: SubagentRun, text = run.resultSummary ?? run.partialOutput ?? '') {
  const bytes = encoder.encode(text).byteLength
  const referenced = typeof run.resultHash === 'string' && hashPattern.test(run.resultHash)
    && run.resultRef === `subagent-result:v1:${run.resultHash}`
    && Number.isSafeInteger(run.resultBytes) && run.resultBytes! >= bytes
  const truncated = run.resultTruncated === true || (referenced && run.resultBytes! > bytes)
  const partial = run.resultKind === 'partial' || (!run.resultSummary && Boolean(run.partialOutput))
  const complete = referenced && run.resultTruncated === false && !truncated
  return { bytes, referenced, truncated, partial, complete,
    label: partial ? t('core.subagentResult.partial') : truncated ? t('core.subagentResult.preview') : t('core.subagentResult.final'),
    notice: truncated ? referenced ? t('core.subagentResult.noticeTruncatedReferenced') : t('core.subagentResult.noticeTruncatedUnreferenced')
      : !complete && text ? t('core.subagentResult.noticeUnverified') : '' }
}

/** Reject changed identity, malformed byte cursors and unbounded server pages. */
export function parseSubagentResultPage(value: unknown, expected: {
  runId: string; offset: number; limitBytes: number; resultRef: string; resultHash: string; totalBytes: number; kind?: 'final' | 'partial'
}): SubagentResultPage {
  const page = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  const bytes = typeof page?.text === 'string' ? encoder.encode(page.text).byteLength : 0
  if (!page || page.runId !== expected.runId || page.resultRef !== expected.resultRef
    || page.resultHash !== expected.resultHash || !hashPattern.test(expected.resultHash)
    || expected.resultRef !== `subagent-result:v1:${expected.resultHash}`
    || !['final', 'partial'].includes(String(page.resultKind)) || (expected.kind !== undefined && page.resultKind !== expected.kind)
    || page.encoding !== 'utf8' || typeof page.text !== 'string' || page.offset !== expected.offset
    || !Number.isSafeInteger(page.totalBytes) || page.totalBytes !== expected.totalBytes || expected.offset > expected.totalBytes
    || bytes > expected.limitBytes || expected.offset + bytes > expected.totalBytes || typeof page.hasMore !== 'boolean'
    || (page.hasMore && (bytes === 0 || page.nextOffset !== expected.offset + bytes || page.nextOffset === page.totalBytes))
    || (!page.hasMore && (expected.offset + bytes !== expected.totalBytes || page.nextOffset !== undefined))) {
    throw new Error(t('core.subagentResult.invalidPage'))
  }
  return page as unknown as SubagentResultPage
}
