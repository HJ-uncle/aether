/** In-process events for media jobs that changed outside any active turn (background delivery). */
export interface MediaJobDeliveredEvent {
  tenantId: string
  sessionId: string
  runId: string
  jobId: string
  status: 'attached' | 'failed'
}

type Listener = (event: MediaJobDeliveredEvent) => void

const listeners = new Set<Listener>()

export function emitMediaJobDelivered(event: MediaJobDeliveredEvent): void {
  for (const listener of listeners) {
    try { listener(event) } catch { /* listeners never affect job state */ }
  }
}

export function onMediaJobDelivered(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
