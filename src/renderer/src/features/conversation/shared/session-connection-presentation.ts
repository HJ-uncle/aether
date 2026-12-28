import type { RecoveryState } from '@renderer/core/engine/chat-recovery-loop'

export function sessionConnectionPresentation(options: {
  ready: boolean
  sessionId: string
  source: number
  connection: RecoveryState | null
  active: boolean
}): { label: string; busy: boolean; retry: boolean; unlock?: boolean } | null {
  if (!options.ready) return { label: '引擎尚未就绪，可以先编辑草稿', busy: false, retry: false }
  const state = options.connection
  if (!state || state.scope?.source !== options.source || state.scope.sessionId !== options.sessionId) return null
  if (state.phase === 'blocked') {
    if (state.unlockable) {
      return { label: '任务状态异常，无法自动恢复连接', busy: false, retry: true, unlock: true }
    }
    return { label: '会话同步未完成，请检查连接后重试', busy: false, retry: true }
  }
  if (state.phase !== 'connecting' && state.phase !== 'retrying') return null
  if (state.failures > 0) return {
    label: options.active ? '连接中断，正在恢复；任务状态待确认' : '正在重新连接并读取会话…',
    busy: true, retry: false
  }
  // 首次读取/后台刷新已由会话正文的「正在读取任务…」占位提示，顶部只保留故障状态，避免双重加载提示。
  return null
}

/**
 * 已有缓存消息、正在后台同步（顶部已显示「正在同步最新内容…」）或首条发送中时，
 * 正文不再同时展示「正在读取任务…」，避免双重加载提示和内容跳动。
 */
export function shouldShowInitialTaskLoading(options: {
  loading: boolean
  launching: boolean
  reconciling: boolean
  hasMessages: boolean
  connection: RecoveryState | null
}): boolean {
  if (options.launching || options.reconciling || options.hasMessages) return false
  const conn = options.connection
  if (conn && (conn.phase === 'blocked' || (conn.failures > 0 && (conn.phase === 'connecting' || conn.phase === 'retrying')))) {
    return false
  }
  return options.loading || (conn?.phase === 'connecting' && conn.failures === 0)
}
