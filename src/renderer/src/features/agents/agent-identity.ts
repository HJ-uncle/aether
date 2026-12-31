import { useEffect, useState } from 'react'
import { t } from '@renderer/core/i18n'
import { requestOrThrow } from '@renderer/core/engine/client'
import { getEngineSource } from '@renderer/core/engine/source'
import { BUILTIN_MAIN_AGENTS, notifyAgentCatalogueChanged, subscribeAgentCatalogueChanges } from '@renderer/core/engine/agent-catalogue'

/** Agent edits can happen while a task stays selected; refresh its identity
 * without resetting the conversation or changing the selected Agent. */
export function notifySessionAgentsChanged(): void {
  notifyAgentCatalogueChanged()
}

export function useSessionAgentIdentity(
  id: string,
  ready: boolean
): {
  name: string
  model: string
  allowedTools?: readonly string[]
  loading: boolean
  error: string | null
} {
  const source = getEngineSource()
  const builtin = BUILTIN_MAIN_AGENTS.find(agent => agent.id === id)
  const [revision, setRevision] = useState(0)
  const [identity, setIdentity] = useState<{
    source: number
    id: string
    name: string
    model: string
    allowedTools?: readonly string[]
    error: string | null
  } | null>(null)
  useEffect(() => {
    if (builtin) return
    const refresh = (): void => setRevision((value) => value + 1)
    return subscribeAgentCatalogueChanges(refresh)
  }, [builtin])
  useEffect(() => {
    if (builtin || !ready) return
    let alive = true
    void requestOrThrow<{ name?: string; model?: string; allowedTools?: unknown }>({
      method: 'GET',
      path: `/agents/${encodeURIComponent(id)}`
    })
      .then((agent) => {
        if (!alive || source !== getEngineSource()) return
        const allowedTools = Array.isArray(agent?.allowedTools)
          ? agent.allowedTools.filter((item): item is string => typeof item === 'string')
          : undefined
        setIdentity({
          source,
          id,
          name: agent?.name?.trim() || '',
          model: agent?.model?.trim() || '',
          allowedTools,
          error: agent?.name?.trim() ? null : t('agents.identity.missingName')
        })
      })
      .catch((cause) => {
        if (alive && source === getEngineSource())
          setIdentity({
            source,
            id,
            name: '',
            model: '',
            allowedTools: undefined,
            error: cause instanceof Error ? cause.message : t('agents.error.loadConfigFailed')
          })
      })
    return () => {
      alive = false
    }
  }, [builtin, id, ready, source, revision])
  if (builtin) return { name: builtin.name, model: '', allowedTools: undefined, loading: false, error: null }
  const current = identity?.source === source && identity.id === id ? identity : null
  return {
    name: current?.name ?? '',
    model: current?.model ?? '',
    allowedTools: current?.allowedTools,
    loading: !current,
    error: current?.error ?? null
  }
}
