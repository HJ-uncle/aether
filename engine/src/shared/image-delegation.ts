/** Paired desktop/engine contract. Client selection is explanatory, never execution authority. */
const selections = ['default', 'explicit', 'off'] as const
const unavailable = ['off', 'missing', 'disabled', 'credential-unavailable', 'tool-calling-unsupported', 'engine-unsupported', 'probe-failed'] as const
const states = ['ready', ...unavailable] as const
const reasons = [...unavailable, 'agent-denied', 'request-denied', 'not-registered'] as const
export interface ImageDelegation {
  selection: typeof selections[number]
  state: typeof states[number]
}

export function normalizeImageDelegation(value: unknown): ImageDelegation | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { selection, state } = value as ImageDelegation
  if (!selections.includes(selection) || !states.includes(state) || (selection === 'off') !== (state === 'off')) return undefined
  return { selection, state }
}

/** One bounded observation per execution attempt. Omitted means unknown, not false. */
export interface ImageDelegationDiagnostic {
  attemptId: string
  agent: 'work' | 'developer' | 'custom' | 'unresolved'
  requested: boolean
  agentAllowed: boolean
  requestAllowed: boolean
  registered: boolean
  resolved?: boolean
  reason?: typeof reasons[number]
  offered?: boolean
  /** Built by the adapter, not an acknowledgement from the upstream provider. */
  wireIncluded?: boolean
  adapter?: 'openai' | 'openai-responses' | 'google' | 'anthropic' | 'ollama'
  toolChoice?: 'auto' | 'none' | 'required' | 'named' | 'other' | 'implicit'
  callParsed?: boolean
  executionStarted?: boolean
  correctionUsed?: boolean
  completedFrames?: number
}

/** Never forward an old attempt's decisions, arbitrary provider data or a raw tool list. */
export function normalizeImageDelegationDiagnostic(value: unknown, attemptId?: string): ImageDelegationDiagnostic | undefined {
  if (!value || typeof value !== 'object' || !attemptId || typeof attemptId !== 'string') return undefined
  const d = value as ImageDelegationDiagnostic
  const { agent, requested, agentAllowed, requestAllowed, registered } = d
  if (d.attemptId !== attemptId || !['work', 'developer', 'custom', 'unresolved'].includes(agent)
    || ![requested, agentAllowed, requestAllowed, registered].every(v => typeof v === 'boolean')) return undefined
  const result: ImageDelegationDiagnostic = { attemptId, agent, requested, agentAllowed, requestAllowed, registered }
  for (const key of ['resolved', 'offered', 'wireIncluded', 'callParsed', 'executionStarted', 'correctionUsed'] as const) {
    if (typeof d[key] === 'boolean') result[key] = d[key]
  }
  if (d.reason && reasons.includes(d.reason)) result.reason = d.reason
  if (d.adapter && ['openai', 'openai-responses', 'google', 'anthropic', 'ollama'].includes(d.adapter)) result.adapter = d.adapter
  if (d.toolChoice && ['auto', 'none', 'required', 'named', 'other', 'implicit'].includes(d.toolChoice)) result.toolChoice = d.toolChoice
  if (typeof d.completedFrames === 'number' && Number.isSafeInteger(d.completedFrames) && d.completedFrames >= 0) result.completedFrames = d.completedFrames
  return result
}
