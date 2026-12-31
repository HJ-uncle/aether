import type { JSX } from 'react'
import { t, useT } from '@renderer/core/i18n'
import { useApp } from '@renderer/core/app-context'
import { DEVELOPER_AGENT_ID } from '@renderer/core/engine/agent-catalogue'
import { useCodegraphIndex } from '@renderer/core/engine/useCodegraphIndex'
import { Icon } from '@renderer/ui/icons'

export type CodegraphAgentAccess = 'enabled' | 'disabled' | 'unknown'

export function resolveCodegraphAgentAccess({ agentId, agentAllowedTools, agentLoading }: {
  agentId?: string
  agentAllowedTools?: readonly string[]
  agentLoading?: boolean
}): CodegraphAgentAccess {
  const id = agentId?.trim() ?? ''
  if (!id || id === DEVELOPER_AGENT_ID) return 'enabled'
  if (agentLoading || !agentAllowedTools) return 'unknown'
  return agentAllowedTools.includes('codegraph') ? 'enabled' : 'disabled'
}

export function codegraphRowSummary({ initialized, access }: {
  initialized: boolean
  access: CodegraphAgentAccess
}): string {
  if (access === 'disabled') {
    return initialized
      ? t('conversation.s1.codegraph.readyAgentDisabled')
      : t('conversation.s1.codegraph.agentDisabledHint')
  }
  return initialized ? t('conversation.s1.codegraph.workspaceReady') : t('conversation.s1.codegraph.helpAiFindRefs')
}

export function ComposerCodegraphRow({ sessionId, path, active, agentId, agentAllowedTools, agentLoading }: {
  sessionId: string
  path?: string
  active: boolean
  agentId?: string
  agentAllowedTools?: readonly string[]
  agentLoading?: boolean
}): JSX.Element | null {
  const translate = useT()
  const { ready } = useApp()
  const hasWorkspace = Boolean(path?.trim())
  const access = resolveCodegraphAgentAccess({ agentId, agentAllowedTools, agentLoading })
  const index = useCodegraphIndex({ sessionId, path, active: active && hasWorkspace && access !== 'disabled', ready })
  if (!hasWorkspace || access === 'disabled') return null
  const summary = !ready ? translate('conversation.s1.codegraph.reconnectToIndex') : index.error ? index.queryFailed ? translate('conversation.s1.codegraph.readFailedRetry') : translate('conversation.s1.codegraph.indexFailedRetry')
    : index.busy ? index.label : index.initialized ? codegraphRowSummary({ initialized: true, access })
      : index.checking || !index.known ? translate('conversation.s1.codegraph.readingWorkspace') : codegraphRowSummary({ initialized: false, access })
  const label = !ready ? translate('conversation.s1.codegraph.disconnected') : index.busy ? translate('conversation.s1.codegraph.indexing') : index.checking || (!index.known && !index.queryFailed) ? translate('conversation.s1.codegraph.reading')
    : index.queryFailed ? translate('conversation.s1.codegraph.reread') : index.error ? translate('conversation.s1.codegraph.retry') : index.initialized ? translate('conversation.s1.codegraph.indexed') : translate('conversation.s1.codegraph.buildIndex')
  return <div className="composer-options__row composer-options__index" aria-busy={index.busy || index.checking}>
    <Icon name="search" size={16} />
    <div className="composer-options__text">
      <div className="composer-options__title">{translate('conversation.s1.codegraph.title')}</div>
      <div className="composer-options__summary" role="status" title={index.error || summary || path || undefined}>{summary}</div>
    </div>
    <button type="button" className="composer-options__dd-btn composer-options__index-action"
      disabled={!active || !ready || index.busy || index.checking || (!index.known && !index.queryFailed) || (index.initialized && !index.error)}
      onClick={index.queryFailed ? index.refresh : index.start}>
      {index.initialized && !index.busy && !index.error ? <Icon name="check" size={14} /> : null}
      <span>{label}</span>
    </button>
  </div>
}
