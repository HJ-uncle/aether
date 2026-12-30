import { t } from '@renderer/core/i18n'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { formatSessionElapsed } from '../conversation/elapsed'

export interface SessionSubagentTiming {
  durationText: string
  durationMs?: number
  timestamp?: { value: number; dateTime: string; text: string; full: string }
  summary: string
}

function validTimestamp(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0 && value <= 8.64e15
}

function validDuration(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0
}

export function formatSubagentElapsed(durationMs: number): string {
  if (durationMs < 1000) return t('collaboration.timing.underOneSecond')
  return formatSessionElapsed(durationMs, true)
}

function timestamp(value: number | undefined, kind: 'started' | 'created', now: number): SessionSubagentTiming['timestamp'] {
  if (!validTimestamp(value)) return undefined
  const date = new Date(value), today = new Date(now)
  const pad = (part: number): string => String(part).padStart(2, '0')
  const day = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const sameDay = date.toDateString() === today.toDateString()
  const prefix = sameDay ? '' : `${date.getFullYear() === today.getFullYear() ? '' : `${date.getFullYear()}/`}${day} `
  const label = t(kind === 'started' ? 'collaboration.timing.startedLabel' : 'collaboration.timing.createdLabel')
  const fullDate = `${date.getFullYear()}/${day} ${clock}:${pad(date.getSeconds())}`
  return { value, dateTime: date.toISOString(), text: t('collaboration.timing.timestamp', { time: `${prefix}${clock}`, label }),
    full: t(kind === 'started' ? 'collaboration.timing.startedFull' : 'collaboration.timing.createdFull', { date: fullDate }) }
}

/** Timing belongs to this invocation. Never borrow an older round or count
 * admission/queue time as execution, and never advance a published snapshot. */
export function sessionSubagentTiming(tool: ToolActivity, now = Date.now()): SessionSubagentTiming {
  const reference = tool.subagentRef
  const run = tool.subagent && (!reference || tool.subagent.runId === reference.identity.runId) ? tool.subagent : undefined
  const createdAt = reference?.identity.createdAt ?? run?.createdAt
  const startedAt = run ? run.startedAt : reference ? undefined : tool.startedAt
  const finishedAt = run ? run.finishedAt : reference ? undefined : tool.finishedAt
  const active = !reference && (run ? ['queued', 'running', 'cancelling'].includes(run.status) : ['running', 'waiting'].includes(tool.state))
  let durationMs: number | undefined
  let durationText = t('collaboration.timing.unrecorded')
  if (run?.status === 'queued' && !validTimestamp(run.startedAt)) {
    durationText = !reference && validTimestamp(createdAt) && validTimestamp(now)
      ? t('collaboration.timing.queued', { duration: formatSubagentElapsed(Math.max(0, now - createdAt)) })
      : t('collaboration.timing.waitingToStart')
  } else if (active && !run) {
    durationText = t('collaboration.timing.preparing')
  } else if (active) {
    if (validTimestamp(startedAt) && validTimestamp(now)) durationMs = Math.max(0, now - startedAt)
    else durationText = t('collaboration.timing.waitingToStart')
  } else if (validDuration(run?.durationMs) && (validTimestamp(startedAt) || run.durationMs > 0)) {
    durationMs = run.durationMs
  } else if (validTimestamp(startedAt) && validTimestamp(finishedAt) && finishedAt >= startedAt) {
    durationMs = finishedAt - startedAt
  } else if (run && !validTimestamp(startedAt) && run.durationMs === 0) {
    durationText = t('collaboration.timing.notStarted')
  }
  if (durationMs !== undefined) durationText = t('collaboration.timing.roundDuration', { duration: formatSubagentElapsed(durationMs) })
  // A parent tool's admission timestamp cannot prove the child began work.
  const stamp = timestamp(run ? run.startedAt : !reference && !active ? startedAt : undefined, 'started', now)
    ?? timestamp(createdAt ?? (!reference ? tool.startedAt : undefined), 'created', now)
  return { durationText, durationMs, timestamp: stamp, summary: [durationText, stamp?.text].filter(Boolean).join(' · ') }
}
