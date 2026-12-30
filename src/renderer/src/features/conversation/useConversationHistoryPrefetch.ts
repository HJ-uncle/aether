import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  pickNextPrefetchTurnId,
  type PrefetchCatalogEntry,
  type PrefetchViewportRange
} from './conversation-history-prefetch'

export interface UseConversationHistoryPrefetchOptions {
  taskId: string
  active: boolean
  catalog: readonly PrefetchCatalogEntry[]
  loadedTurnIds: readonly string[]
  /** null means no authoritative result, e.g. a refresh took priority. */
  loadDisplayTurn: (userMessageId: string, background: boolean) => Promise<boolean | null>
}

export interface ConversationHistoryPrefetchState {
  failedTurnIds: ReadonlySet<string>
  retryingTurnId: string | null
  handleViewportRange: (range: PrefetchViewportRange) => void
  ensureTurn: (userMessageId: string) => void
  retryTurn: (userMessageId: string) => Promise<boolean>
}

export function useConversationHistoryPrefetch({
  taskId,
  active,
  catalog,
  loadedTurnIds,
  loadDisplayTurn
}: UseConversationHistoryPrefetchOptions): ConversationHistoryPrefetchState {
  const [failedTurnIds, setFailedTurnIds] = useState<ReadonlySet<string>>(() => new Set())
  const [retryingTurnId, setRetryingTurnId] = useState<string | null>(null)
  const loaded = useMemo(() => new Set(loadedTurnIds), [loadedTurnIds])
  // The child reports its first viewport in a layout effect, before passive
  // effects can reset the previous task. Give each task its own request owner.
  const owner = useMemo(() => ({
    taskId,
    pending: new Set<string>(),
    range: null as PrefetchViewportRange | null,
    resume: null as ReturnType<typeof setTimeout> | null
  }), [taskId])
  const latest = useRef({ owner, active, catalog, loaded, loadDisplayTurn, failedTurnIds })
  latest.current = { owner, active, catalog, loaded, loadDisplayTurn, failedTurnIds }

  useEffect(() => {
    setFailedTurnIds(previous => previous.size ? new Set() : previous)
    setRetryingTurnId(null)
    return () => {
      if (owner.resume !== null) clearTimeout(owner.resume)
      owner.pending.clear()
    }
  }, [owner])

  useEffect(() => {
    setFailedTurnIds(previous => {
      if (!previous.size) return previous
      const next = new Set(previous)
      for (const id of previous) if (loaded.has(id)) next.delete(id)
      return next.size === previous.size ? previous : next
    })
  }, [loaded])

  const request = useCallback(async function read(id: string, background: boolean): Promise<boolean> {
    const view = latest.current
    if (!id || view.owner !== owner || !view.active || owner.pending.has(id)) return false
    if (view.loaded.has(id)) return true
    if (background && view.failedTurnIds.has(id)) return false
    owner.pending.add(id)
    if (!background) setRetryingTurnId(id)
    const result = await view.loadDisplayTurn(id, background).catch(() => false)
    if (latest.current.owner !== owner || !owner.pending.delete(id)) return false
    if (!background) setRetryingTurnId(current => current === id ? null : current)
    const ok = result === true || latest.current.loaded.has(id)
    // Keep the disabled retry control mounted while a manual read is pending.
    // A cancelled read must never leave this gap on the failure blacklist.
    const failed = !ok && result === false
    setFailedTurnIds(previous => {
      if (failed === previous.has(id)) return previous
      const next = new Set(previous)
      if (failed) next.add(id)
      else next.delete(id)
      return next
    })
    if (!ok && !failed && owner.range && owner.resume === null) {
      // Coalesce cancellations and re-evaluate the latest viewport, not the old
      // anchor. Consume the range once: a blocked mutation must not poll.
      owner.resume = setTimeout(() => {
        owner.resume = null
        const current = latest.current
        if (current.owner !== owner || !current.active || !owner.range || owner.pending.size) return
        const next = pickNextPrefetchTurnId(current.catalog, owner.range, current.loaded, owner.pending, current.failedTurnIds)
        owner.range = null
        if (next) void read(next, true)
      }, 64)
    }
    return ok
  }, [owner])

  const handleViewportRange = useCallback((range: PrefetchViewportRange): void => {
    if (!active) return
    owner.range = range
    const view = latest.current
    const next = pickNextPrefetchTurnId(view.catalog, range, view.loaded, owner.pending, view.failedTurnIds)
    if (next) void request(next, true)
  }, [active, owner, request])
  const ensureTurn = useCallback((id: string) => { void request(id, true) }, [request])
  const retryTurn = useCallback((id: string) => request(id, false), [request])

  return { failedTurnIds, retryingTurnId, handleViewportRange, ensureTurn, retryTurn }
}
