import { useEffect, useState } from 'react'
import type { UpdateSnapshot } from '@shared/updates'

/** Shared subscription for update snapshots; guards against out-of-order IPC replies. */
export function useUpdateSnapshot(): UpdateSnapshot | undefined {
  const api = typeof window !== 'undefined' ? window.aether?.updates : undefined
  const [snapshot, setSnapshot] = useState<UpdateSnapshot>()

  useEffect(() => {
    if (!api) return
    let active = true
    const accept = (next: UpdateSnapshot): void => {
      if (!active) return
      setSnapshot(current => current && current.revision >= next.revision ? current : next)
    }
    const unsubscribe = api.onChanged(accept)
    void api.getSnapshot().then(accept, () => undefined)
    return () => { active = false; unsubscribe() }
  }, [api])

  return snapshot
}
