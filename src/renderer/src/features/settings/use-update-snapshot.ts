import { useCallback, useEffect, useState } from 'react'
import type { UpdateSnapshot } from '@shared/updates'

/** Replies from commands and the initial read can arrive after newer broadcasts. */
export function useUpdateState() {
  const api = typeof window !== 'undefined' ? window.aether?.updates : undefined
  const [snapshot, setSnapshot] = useState<UpdateSnapshot>()
  const [failed, setFailed] = useState(false)
  const accept = useCallback((next: UpdateSnapshot): void => {
    setSnapshot(current => current && current.revision >= next.revision ? current : next)
  }, [])
  const reload = useCallback((): void => {
    setFailed(false)
    if (!api) { setFailed(true); return }
    void api.getSnapshot().then(accept, () => setFailed(true))
  }, [api, accept])

  useEffect(() => {
    const unsubscribe = api?.onChanged(accept)
    reload()
    return unsubscribe
  }, [api, accept, reload])

  return { snapshot, accept, failed: !snapshot && failed, reload }
}

export function useUpdateSnapshot(): UpdateSnapshot | undefined {
  return useUpdateState().snapshot
}
