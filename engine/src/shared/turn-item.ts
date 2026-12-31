/**
 * Turn -> Item presentation event contract (engine side).
 * Strictly limited to engine->UI SSE projection and local history metadata;
 * MUST NEVER be serialized into outbound LLM system/tools/messages payloads
 * so prompt cache prefix hit rates remain 100% unaffected.
 */
export type TurnItemKind = 'reasoning' | 'narration' | 'answer' | 'tool'

export type TurnItemPhase = 'started' | 'delta' | 'completed' | 'failed'

export type TurnItemRole = 'process' | 'answer'

export interface TurnItemEvent {
  itemId: string
  turnId?: string
  kind: TurnItemKind
  phase: TurnItemPhase
  role?: TurnItemRole
  toolCallId?: string
}
