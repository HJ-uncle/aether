import { createContext, useContext, useMemo, useState, type JSX } from 'react'
import { t, useT } from '@renderer/core/i18n'
import { getEngineStorageKey } from '@renderer/core/engine/source'
import type { PendingInteraction, PendingOption, PendingQuestionGroup } from '@renderer/core/engine/pending'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { QuestionCard } from '../../interactions/QuestionCard'

export interface InlineSupplementHandler {
  submit: (text: string) => Promise<void>
}

export const InlineSupplementContext = createContext<InlineSupplementHandler | null>(null)
export const useInlineSupplement = (): InlineSupplementHandler | null => useContext(InlineSupplementContext)

export interface InlineAskSavedState {
  status: 'answered' | 'dismissed'
  summary?: string
  updatedAt: number
}

const MAX_INLINE_ASK_ENTRIES = 100
const MAX_INLINE_ASK_SUMMARY_CHARS = 200
const memoryFallbackByKey = new Map<string, Record<string, InlineAskSavedState>>()

export function inlineAskStateStorageKey(sessionId: string, source = getEngineStorageKey()): string {
  return `aether:inlineAskState:${source}:${sessionId}`
}

function normalizeEntry(value: unknown): InlineAskSavedState | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const status = record.status === 'answered' || record.status === 'dismissed' ? record.status : null
  const updatedAt = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : 0
  if (!status) return null
  const summary = typeof record.summary === 'string' && record.summary.trim()
    ? record.summary.trim().slice(0, MAX_INLINE_ASK_SUMMARY_CHARS)
    : undefined
  return { status, updatedAt, ...(summary ? { summary } : {}) }
}

function readBucket(bucketKey: string): Record<string, InlineAskSavedState> {
  if (typeof localStorage === 'undefined') {
    return memoryFallbackByKey.get(bucketKey) ?? {}
  }
  try {
    const raw = localStorage.getItem(bucketKey)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const normalized: Record<string, InlineAskSavedState> = {}
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      const entry = normalizeEntry(value)
      if (id && entry) normalized[id] = entry
    }
    memoryFallbackByKey.set(bucketKey, normalized)
    return normalized
  } catch {
    memoryFallbackByKey.delete(bucketKey)
    return {}
  }
}

function trimBucket(bucket: Record<string, InlineAskSavedState>): Record<string, InlineAskSavedState> {
  const entries = Object.entries(bucket)
  if (entries.length <= MAX_INLINE_ASK_ENTRIES) return bucket
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
  return Object.fromEntries(entries.slice(0, MAX_INLINE_ASK_ENTRIES))
}

function writeBucket(bucketKey: string, bucket: Record<string, InlineAskSavedState>): void {
  const trimmed = trimBucket(bucket)
  memoryFallbackByKey.set(bucketKey, trimmed)
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(bucketKey, JSON.stringify(trimmed))
    }
  } catch {
    // Ignore QuotaExceededError or disabled storage; memory fallback keeps UI responsive.
  }
}

export function readInlineAskUserState(
  sessionId: string | undefined,
  toolId: string,
  source?: string
): InlineAskSavedState | undefined {
  if (!sessionId || !toolId) return undefined
  return readBucket(inlineAskStateStorageKey(sessionId, source))[toolId]
}

export function saveInlineAskUserState(
  sessionId: string | undefined,
  toolId: string,
  state: Omit<InlineAskSavedState, 'updatedAt'> & { updatedAt?: number },
  source?: string
): InlineAskSavedState {
  const normalized: InlineAskSavedState = {
    status: state.status,
    updatedAt: typeof state.updatedAt === 'number' && Number.isFinite(state.updatedAt) ? state.updatedAt : Date.now(),
    ...(state.summary?.trim() ? { summary: state.summary.trim().slice(0, MAX_INLINE_ASK_SUMMARY_CHARS) } : {})
  }
  if (!sessionId || !toolId) return normalized
  const bucketKey = inlineAskStateStorageKey(sessionId, source)
  const bucket = { ...readBucket(bucketKey), [toolId]: normalized }
  writeBucket(bucketKey, bucket)
  return normalized
}

export function forgetInlineAskUserState(sessionId: string, source?: string): void {
  if (!sessionId) return
  const bucketKey = inlineAskStateStorageKey(sessionId, source)
  memoryFallbackByKey.delete(bucketKey)
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(bucketKey)
    }
  } catch {
    // Ignore storage removal errors during session cleanup.
  }
}

function normalizeOption(raw: unknown): PendingOption | null {
  if (typeof raw === 'string') {
    const label = raw.trim()
    return label ? { label, value: label } : null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const label = typeof record.label === 'string' ? record.label.trim() : ''
  if (!label) return null
  const description = typeof record.description === 'string' && record.description.trim()
    ? record.description.trim()
    : undefined
  return { label, value: label, ...(description ? { description } : {}) }
}

function normalizeGroup(raw: Record<string, unknown>): PendingQuestionGroup | null {
  const question = typeof raw.question === 'string' ? raw.question.trim() : ''
  if (!question) return null
  const options = Array.isArray(raw.options)
    ? raw.options.map(normalizeOption).filter((item): item is PendingOption => item !== null)
    : []
  if (options.length < 2) return null
  const tab = typeof raw.header === 'string' ? raw.header.trim() : ''
  return {
    tab,
    question,
    options,
    multiSelect: raw.multiSelect === true,
    allowInput: true
  }
}

export function parseNonBlockingAskUser(toolId: string, rawArgs: string): PendingInteraction | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawArgs)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const groups: PendingQuestionGroup[] = Array.isArray(record.questions)
    ? record.questions
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
      .map(normalizeGroup)
      .filter((item): item is PendingQuestionGroup => item !== null)
    : [normalizeGroup(record)].filter((item): item is PendingQuestionGroup => item !== null)
  if (groups.length === 0) return null
  return {
    kind: 'ask',
    question: groups[0].question,
    options: groups[0].options,
    toolCallId: toolId,
    toolName: 'ask_user',
    multiSelect: groups[0].multiSelect,
    groups
  }
}

function formatAnswerSummary(groups: PendingQuestionGroup[], values: string[][], freeText: string[]): string {
  const parts = groups.map((group, index) => {
    const picked = (values[index] ?? []).map((item) => item.trim()).filter(Boolean)
    const typed = (freeText[index] ?? '').trim()
    const answer = [...picked, ...(typed ? [typed] : [])].join(t('conversation.s1.inlineAsk.itemSeparator'))
    if (!answer) return ''
    return groups.length > 1 ? t('conversation.s1.inlineAsk.groupAnswer', { label: group.tab || group.question, answer }) : answer
  }).filter(Boolean)
  return parts.join(t('conversation.s1.inlineAsk.groupSeparator'))
}

export function InlineAskUserCard({
  tool,
  sessionId
}: {
  tool: ToolActivity
  sessionId?: string
}): JSX.Element | null {
  const translate = useT()
  const handler = useInlineSupplement()
  const pending = useMemo(() => parseNonBlockingAskUser(tool.id, tool.args), [tool.id, tool.args])
  const scopeKey = `${sessionId ?? 'local'}:${tool.id}`
  const groupCount = pending?.groups.length ?? 0
  const draftKey = `${scopeKey}:${groupCount}`
  const [savedState, setSavedState] = useState<{ key: string; value: InlineAskSavedState | undefined }>(() => ({
    key: scopeKey,
    value: readInlineAskUserState(sessionId, tool.id)
  }))
  const [draftState, setDraftState] = useState<{ key: string; values: string[][]; freeText: string[] }>(() => ({
    key: draftKey,
    values: Array.from({ length: groupCount }, () => []),
    freeText: Array.from({ length: groupCount }, () => '')
  }))
  const [submitting, setSubmitting] = useState(false)
  const [errorState, setErrorState] = useState<{ key: string; message: string }>({ key: scopeKey, message: '' })

  let saved = savedState.value
  if (savedState.key !== scopeKey) {
    saved = readInlineAskUserState(sessionId, tool.id)
    setSavedState({ key: scopeKey, value: saved })
  }

  let values = draftState.values
  let freeText = draftState.freeText
  if (draftState.key !== draftKey) {
    values = Array.from({ length: groupCount }, () => [])
    freeText = Array.from({ length: groupCount }, () => '')
    setDraftState({ key: draftKey, values, freeText })
  }

  const error = errorState.key === scopeKey ? errorState.message : ''
  const setError = (message: string): void => setErrorState({ key: scopeKey, message })

  if (!pending) return null

  if (saved?.status === 'dismissed') {
    return (
      <div className="logline__detail" style={{ color: 'var(--fg-muted)', fontSize: 12 }}>
        {translate('conversation.s1.inlineAsk.dismissed')}
      </div>
    )
  }

  if (saved?.status === 'answered') {
    return (
      <div className="logline__detail" style={{ color: 'var(--fg-muted)', fontSize: 12 }}>
        {translate('conversation.s1.inlineAsk.answeredSummary', { summary: saved.summary || translate('conversation.s1.inlineAsk.sent') })}
      </div>
    )
  }

  const summary = formatAnswerSummary(pending.groups, values, freeText)
  const canSubmit = Boolean(handler && summary && !submitting)

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (!handler || !summary || submitting) return
    setSubmitting(true)
    setError('')
    try {
      const text = pending.groups.length > 1
        ? translate('conversation.s1.inlineAsk.supplementMulti', { summary })
        : translate('conversation.s1.inlineAsk.supplementSingle', { question: pending.question, summary })
      await handler.submit(text)
      const next = saveInlineAskUserState(sessionId, tool.id, { status: 'answered', summary })
      setSavedState({ key: scopeKey, value: next })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : translate('conversation.s1.inlineAsk.sendFailed'))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDismiss = (): void => {
    const next = saveInlineAskUserState(sessionId, tool.id, { status: 'dismissed' })
    setSavedState({ key: scopeKey, value: next })
  }

  return (
    <form
      className="work-pending work-pending--question"
      aria-label={translate('conversation.s1.inlineAsk.formAria')}
      aria-busy={submitting}
      style={{ marginTop: 6 }}
      onSubmit={(event) => { void handleSubmit(event) }}
    >
      <div style={{ fontSize: 12, color: 'var(--fg-muted)', padding: '6px 12px 0' }}>
        {translate('conversation.s1.inlineAsk.nonBlockingBanner')}
      </div>
      <QuestionCard
        pending={pending}
        values={values}
        freeText={freeText}
        blocked={submitting || !handler}
        submitting={submitting}
        allowIncomplete
        hideFooter
        onSelect={(index, value, checked) => {
          setDraftState((prev) => {
            const base = prev.key === draftKey
              ? prev.values
              : Array.from({ length: groupCount }, () => [])
            const nextValues = Array.from({ length: groupCount }, (_, i) => {
              const list = base[i] ?? []
              if (i !== index) return list
              const multi = pending.groups[index]?.multiSelect === true
              if (!multi) return checked ? [value] : []
              return checked ? [...new Set([...list, value])] : list.filter((item) => item !== value)
            })
            return {
              key: draftKey,
              values: nextValues,
              freeText: prev.key === draftKey ? prev.freeText : Array.from({ length: groupCount }, () => '')
            }
          })
        }}
        onText={(index, value) => {
          setDraftState((prev) => {
            const baseText = prev.key === draftKey
              ? prev.freeText
              : Array.from({ length: groupCount }, () => '')
            const nextFreeText = Array.from({ length: groupCount }, (_, i) => (i === index ? value : (baseText[i] ?? '')))
            return {
              key: draftKey,
              values: prev.key === draftKey ? prev.values : Array.from({ length: groupCount }, () => []),
              freeText: nextFreeText
            }
          })
        }}
      />
      {error ? <p className="work-pending__error" role="alert">{error}</p> : null}
      <div className="work-question__inline-actions" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '0 12px 10px' }}>
        <button type="button" className="btn btn--sm" disabled={submitting} onClick={handleDismiss}>{translate('conversation.s1.inlineAsk.dismiss')}</button>
        <button type="submit" className="btn btn--sm btn--primary" data-pending-action={submitting ? 'true' : undefined} disabled={!canSubmit}>
          {submitting ? translate('conversation.s1.inlineAsk.sending') : translate('conversation.s1.inlineAsk.send')}
        </button>
      </div>
    </form>
  )
}
