/**
 * Turn -> Item presentation event contract (shared between engine and desktop).
 * Strictly limited to engine->UI projection and local history metadata;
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
