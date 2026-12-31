import { createContext, use, useEffect, useState, type JSX, type ReactNode } from 'react'
import { t, useT } from '@renderer/core/i18n'
import { commandAwaitingLaunch } from '@renderer/core/engine/command-job-state'
import { isSupersededRunningTool } from '@renderer/core/engine/chat-timeline'
import { isVisibleToolActivity } from '@renderer/core/engine/task-plan'
import { toolDisplayName } from '@renderer/core/engine/tool-labels'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { sessionSubagentName } from '../collaboration/subagents'
import { sessionDependencyProgress } from '../sessions/dependency-progress'
import type { SessionController } from '../sessions/session-presentation'
import { sessionMessageThinking, sessionThinkingLabel, sessionToolTarget } from './message-timeline'
import { sessionMessageRunning } from './tool-presentation'
import { sessionToolProgress } from './tool-progress'
import { sessionWaitingStatus } from './waiting-status'

export function toolFeedback(tool: ToolActivity, workspacePath?: string | null) {
  const name = tool.name === 'subagent' || tool.subagent || tool.subagentRef ? sessionSubagentName(tool) : undefined
  const awaiting = commandAwaitingLaunch(tool)
  const progress = !name && !awaiting ? sessionToolProgress(tool, 'running') : undefined
  const target = sessionToolTarget(tool, workspacePath)
  const progressPrefix = progress?.kind === 'determinate' || progress?.kind === 'preparing' ? progress.label : undefined
  const detail = progressPrefix
    ? (target ? `${progressPrefix} · ${target}` : progressPrefix)
    : (target || t('conversation.core.runFeedback.executingAction'))
  return {
    phase: 'tool' as const, toolId: tool.id, label: awaiting ? t('conversation.core.runFeedback.awaitingLaunch') : `${name ?? toolDisplayName(tool.name)}…`,
    detail,
    fullTarget: sessionToolTarget(tool, undefined, true), subagent: Boolean(name),
    progress
  }
}

export type Stage = ReturnType<typeof toolFeedback>
  | { phase: 'waiting_children'; label: string; detail: string; accessibleLabel: string }
  | { phase: 'waiting'; label: string; icon: ReturnType<typeof sessionWaitingStatus>['icon']; detail?: undefined }
  | { phase: 'preparing' | 'stopping' | 'compacting' | 'retrying' | 'thinking' | 'generating' | 'processing'; label: string; detail?: undefined }

export function stageText(stage: Stage): string {
  return stage.detail ? `${stage.label} · ${stage.detail}` : stage.label
}

function runFeedback(controller: SessionController, pendingCount: number, taskMode: boolean) {
  const waiting = controller.pending.length > 0
  const recovering = !controller.ready || Boolean(controller.historyRecovery &&
    (controller.historyRecovery.phase === 'blocked' || controller.historyRecovery.failures > 0 &&
      ['connecting', 'retrying'].includes(controller.historyRecovery.phase)))
  const message = controller.messages.findLast(item => item.role === 'assistant')
  const terminal = !controller.launching && message?.run && !sessionMessageRunning(message)
  const active = !recovering && !terminal && (controller.pendingInitialStart || controller.launching || controller.streaming || controller.stopping || waiting)
  const current = message && (controller.stopping || sessionMessageRunning(message)) ? message : null
  const startedAt = current?.run?.startedAt ?? current?.startedAt ?? current?.createdAt
    ?? (controller.launching ? controller.activeTask?.createdAt : undefined)
  const pendingAsk = controller.pending.filter(item => item.kind === 'ask').length
  const pendingSourceWait = controller.pending.filter(item => item.kind === 'permission' && item.sourceChange?.wait).length
  const pendingPermission = controller.pending.filter(item => item.kind === 'permission' && !item.sourceChange?.wait).length
  const waitingStatus = sessionWaitingStatus(pendingAsk, pendingPermission, pendingSourceWait)
  const isSourceWaitOnly = pendingSourceWait > 0 && !pendingAsk && !pendingPermission

  function resolveStage(): Stage {
    if (controller.stopping) return { phase: 'stopping', label: t('conversation.core.runFeedback.stopping') }
    if (controller.launching) return { phase: 'preparing', label: t('conversation.core.runFeedback.preparing') }
    if (waiting) return { phase: 'waiting', icon: waitingStatus.icon, label: pendingCount > 1 ? t('conversation.core.runFeedback.pendingMultiple', { count: pendingCount }) : waitingStatus.label }
    if (current?.run?.compaction?.phase === 'running') return { phase: 'compacting', label: t('conversation.core.runFeedback.compacting') }
    if (current?.capacityRetry) {
      return {
        phase: 'retrying',
        label: current.capacityRetryMax
          ? t('conversation.core.runFeedback.capacityRetry', { attempt: current.capacityRetry, maxAttempts: current.capacityRetryMax })
          : t('conversation.core.runFeedback.capacityRetryUnknownMax', { attempt: current.capacityRetry })
      }
    }
    const dependency = sessionDependencyProgress(current?.run)
    if (dependency) return { phase: 'waiting_children', ...dependency }
    let pendingCommand: ToolActivity | undefined
    const running = current?.tools.findLast(tool => {
      if (tool.state !== 'running' || !isVisibleToolActivity(tool)) return false
      if (commandAwaitingLaunch(tool)) {
        if (!pendingCommand && !isSupersededRunningTool(current, tool)) pendingCommand = tool
        return false
      }
      return !isSupersededRunningTool(current, tool)
    })
    if (running) return toolFeedback(running, controller.workspacePath)
    if (pendingCommand) return toolFeedback(pendingCommand, controller.workspacePath)
    if (current && sessionMessageThinking(current)) return { phase: 'thinking', label: sessionThinkingLabel() }
    // An earlier progress note is not fresh output after a tool has finished.
    if (current?.content && (!current.items?.length || current.items.at(-1)?.kind === 'content')) {
      return { phase: 'generating', label: t('conversation.core.runFeedback.generating') }
    }
    if (taskMode) {
      return { phase: 'processing', label: current?.tools.length || current?.content
        ? t('conversation.core.todo.working') : t('conversation.core.runFeedback.preparing') }
    }
    return { phase: 'processing', label: t('conversation.core.runFeedback.waitingAgent') }
  }

  return { active, waiting, waitingIcon: waitingStatus.icon, isSourceWaitOnly, startedAt,
    messageId: current?.id, runId: current?.run?.runId, sessionId: controller.activeTask?.id, stage: resolveStage() }
}

type Feedback = ReturnType<typeof runFeedback>
const FeedbackContext = createContext<Feedback | null>(null)

// Only bridge a brief gap after an activity. Never defer a decision, a new tool,
// a terminal event or another run. Streaming updates must not restart the timer.
function useStableStage(live: Feedback, scope: string): Stage {
  const { stage } = live
  const [previous, setPrevious] = useState<{ key: string; stage: Stage } | null>(null)
  const key = live.active && live.messageId ? JSON.stringify([scope, live.runId, live.messageId]) : null
  const hold = previous && previous.key === key && stage.phase === 'processing'
  useEffect(() => {
    if (!hold) return
    const timer = window.setTimeout(() => setPrevious(null), 240)
    return () => window.clearTimeout(timer)
  }, [hold])
  if (hold) return previous.stage
  if (key && (stage.phase === 'tool' || stage.phase === 'thinking')) {
    const last = previous?.stage
    if (previous?.key !== key || last?.phase !== stage.phase || last.label !== stage.label ||
      stage.phase === 'tool' && last.phase === 'tool' && (
        last.toolId !== stage.toolId || last.detail !== stage.detail || last.fullTarget !== stage.fullTarget ||
        last.progress?.kind !== stage.progress?.kind ||
        (stage.progress?.kind === 'determinate' && last.progress?.kind === 'determinate' &&
          (last.progress.processed !== stage.progress.processed || last.progress.total !== stage.progress.total))
      )) {
      setPrevious({ key, stage })
    }
  } else if (previous) setPrevious(null)
  return stage
}

export function SessionRunFeedbackProvider({ controller, scope, pendingCount, taskMode = false, children }: {
  controller: SessionController; scope: string; pendingCount: number; taskMode?: boolean; children: ReactNode
}): JSX.Element {
  useT()
  const live = runFeedback(controller, pendingCount, taskMode)
  const stage = useStableStage(live, scope)
  return <FeedbackContext.Provider value={{ ...live, stage }}>{children}</FeedbackContext.Provider>
}

export function useSessionRunFeedback(): Feedback {
  const feedback = use(FeedbackContext)
  if (!feedback) throw new Error('SessionRunStatus requires SessionRunFeedbackProvider')
  return feedback
}

// React 19's use() lets historical turns skip the live subscription entirely.
export function useMessageStage(running: boolean, sessionId: string, messageId: string): Stage | undefined {
  const feedback = running ? use(FeedbackContext) : null
  return feedback?.active && feedback.sessionId === sessionId && feedback.messageId === messageId ? feedback.stage : undefined
}
