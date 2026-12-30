import { useEffect, useRef, useState } from 'react'
import { requestOrThrow } from '@renderer/core/engine/client'
import { getEngineSource, getExpectedEngine } from '@renderer/core/engine/source'
import { t } from '@renderer/core/i18n'
import { toast } from '@renderer/core/toast'

interface ExecutionSettings {
  GOVERNANCE_MODE?: string
  SUBAGENT_CONCURRENCY_LIMIT?: number
  managedKeys?: string[]
  permissions?: { canManage: boolean }
  subagentConcurrency?: { defaultLimit: number; min: number; max: number; effectiveLimit: number; scope: string; hotReload: boolean }
}

type Update = { GOVERNANCE_MODE: string } | { SUBAGENT_CONCURRENCY_LIMIT: number }
const read = (expectedEngine: ReturnType<typeof getExpectedEngine>) =>
  requestOrThrow<ExecutionSettings>({ method: 'GET', path: '/settings', expectedEngine })
const message = (reason: unknown): string => reason instanceof Error ? reason.message : String(reason)

// The first GET is shared. Later reads belong only to the field that requested them:
// a slow confirmation must never overwrite another field's newer value or draft.
export function useAgentExecutionSettings(source: number, ready: boolean) {
  const [initial, setInitial] = useState<{ settings?: ExecutionSettings; error?: string }>({})
  useEffect(() => {
    if (!ready || source !== getEngineSource()) return
    let cancelled = false
    void read(getExpectedEngine()).then(settings => {
      if (!cancelled && source === getEngineSource()) setInitial({ settings })
    }, reason => {
      if (!cancelled && source === getEngineSource()) setInitial({ error: message(reason) })
    })
    return () => { cancelled = true }
  }, [source, ready])

  const governance = useExecutionField(source, ready, initial)
  const concurrency = useExecutionField(source, ready, initial)
  return { governance, concurrency }
}

export type ExecutionField = ReturnType<typeof useExecutionField>
function useExecutionField(source: number, ready: boolean, initial: { settings?: ExecutionSettings; error?: string }) {
  const [confirmed, setConfirmed] = useState<ExecutionSettings>()
  const [failure, setFailure] = useState<string>()
  const [pending, setPending] = useState(false)
  const active = useRef(false)
  const busy = useRef(false)
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const current = (): boolean => active.current && source === getEngineSource()
  const settings = confirmed ?? initial.settings
  const error = failure ?? initial.error
  const loading = pending || (ready && !settings && !error)
  const canManage = settings?.permissions?.canManage === true

  async function refresh(update?: Update): Promise<boolean> {
    if (!current() || !ready || loading || busy.current || (update && !canManage)) return false
    const expectedEngine = getExpectedEngine()
    busy.current = true
    setPending(true)
    setFailure('')
    try {
      if (update) {
        const result = await requestOrThrow<{ updated: boolean }>({ method: 'PUT', path: '/settings', expectedEngine, body: update })
        if (!current()) return false
        if ('GOVERNANCE_MODE' in update && result?.updated !== true) throw new Error(t('models.execution.error.notConfirmed'))
      }
      const value = await read(expectedEngine)
      if (!current()) return false
      setConfirmed(value)
      if (!update) return true
      if ('GOVERNANCE_MODE' in update) {
        if (value.GOVERNANCE_MODE !== update.GOVERNANCE_MODE) throw new Error(t('models.execution.error.governanceMismatch'))
        toast.success(t('models.execution.toast.governanceSaved'))
      } else {
        const limit = update.SUBAGENT_CONCURRENCY_LIMIT
        if (value.subagentConcurrency?.effectiveLimit !== limit) throw new Error(t('models.execution.error.concurrencyMismatch'))
        toast.success(t('models.execution.toast.concurrencySaved', { limit }))
      }
      return true
    } catch (reason) {
      if (current()) setFailure(message(reason))
      return false
    } finally {
      busy.current = false
      if (current()) setPending(false)
    }
  }
  return { settings, ready, canManage, loading, error, refresh, dismiss: () => setFailure('') }
}
