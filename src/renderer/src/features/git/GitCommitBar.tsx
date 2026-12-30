/**
 * 提交信息输入与提交操作栏（仅在 Git 管理视图中显示）
 *
 * Git 提交输入框组件：
 * - 输入框随内容自动撑高（最多 10 行），Enter 提交（仅当主按钮处于提交态）；
 * - 右上角 AI 生成提交信息按钮（gitSuggestCommitMessage，成功后回填输入框）；
 * - 主操作槽位：有改动时「提交」（暂存区非空只提交暂存区，否则 smart commit 全量）；
 *   仓库干净后按上游状态切换为「同步更改」/「发布」；
 * - 右侧下拉（ContextMenu）：提交（暂存区）/ 提交（全部改动）/ 提交并推送 / 提交并同步 /
 *   amend / undo / 空提交 / 同步 / 拉取 / 推送|发布。
 *
 * 与源的差异：错误反馈走全局 toast（core/toast.ts）。
 */
import { useEffect, useRef, useState, type JSX } from 'react'
import { toast } from '../../core/toast'
import {
  busyOperationOf,
  canCommitOf,
  canCommitStagedOf,
  conflictFilesOf,
  hasChangesToCommitOf,
  stagedFilesOf,
  changeCountOf
} from '@renderer/core/git/git-store'
import { useGitActions, useGitStore } from '@renderer/core/git/git-context'
import { assertGitTarget, gitUtilityChat } from '../../core/git/git-target'
import { useApp } from '../../core/app-context'
import { runGitRemoteAction, type GitRemoteAction } from '../../core/git/git-remote-actions'
import { chooseMergeStrategy, type ChooseStrategy } from '../../core/git/git-merge-strategy'
import { ContextMenu, type ContextMenuItem } from '../../ui/ContextMenu'
import { PromptDialog } from '../../ui/PromptDialog'
import { pickDivergedStrategy } from './DivergedStrategyDialog'
import { Icon } from '../../ui/icons'
import { Spinner } from '../../ui/ui-primitives'
import { useT } from '@renderer/core/i18n'
import './git-commitbar.css'

/**
 * 规整模型返回的提交信息，保留标题下面的正文。
 *
 * 轻任务模型有时会把结果包在 Markdown 围栏或“提交信息：”标签里；
 * 这里只清理包装，不截断正文，避免几十个文件的改动最后只剩一句标题。
 */
export { cleanAiCommitMessage } from '../../core/git/commit-message'
import { prepareCommitSuggestion } from '../../core/git/commit-message'

const remoteActionLabelKeys: Record<GitRemoteAction, string> = {
  sync: 'git.remote.sync',
  pull: 'git.remote.pull',
  pullRebase: 'git.remote.pullRebase',
  push: 'git.remote.push',
  fetch: 'git.remote.fetch',
  publish: 'git.remote.publish'
}

export type GitCommitMenuAction = 'commitStaged' | 'commitAll' | 'fetch' | 'pull' | 'push' | 'sync' | 'publish'
export type GitCommitMenuAvailability = Record<GitCommitMenuAction, boolean>
export type GitCommitMenuActions = Record<GitCommitMenuAction, () => void | Promise<void>>

export interface GitCommitBarProps {
  onMenuActionsChange?: (availability: GitCommitMenuAvailability | null, actions: GitCommitMenuActions | null) => void
}

export function GitCommitBar({ onMenuActionsChange }: GitCommitBarProps = {}): JSX.Element {
  const t = useT()
  const {
    setCommitMessage,
    getCommitDraftRevision,
    getGitState,
    commit,
    commitStaged,
    commitAll,
    commitAmend,
    undoCommit,
    commitEmpty,
    push,
    forceRefreshGit,
    gitRemoteStore,
    mergeStrategyStore
  } = useGitActions()
  const store = useGitActions()
  const s = useGitStore()
  const { settings } = useApp()
  const [suggesting, setSuggesting] = useState(false)
  const [remotePending, setRemotePending] = useState<GitRemoteAction | ''>('')
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  /** SSH 口令 / 空提交信息两个对话框的开关 */
  const [sshAsk, setSshAsk] = useState<{ resolve: (v: string | null) => void } | null>(null)
  const [emptyAsk, setEmptyAsk] = useState(false)
  const mounted = useRef(false)
  const suggestInFlight = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const menuCallbackRef = useRef(onMenuActionsChange)
  menuCallbackRef.current = onMenuActionsChange

  const opBusy = busyOperationOf(s) !== ''
  const hasConflicts = conflictFilesOf(s).length > 0
  const hasChanges = hasChangesToCommitOf(s)
  const canCommit = canCommitOf(s)
  const canCommitStaged = canCommitStagedOf(s)
  const hasPendingSync = (s.ahead ?? 0) > 0 || (s.behind ?? 0) > 0

  /** 主按钮语义优先级：Commit > Publish > Sync */
  const primaryMode: 'commit' | 'publish' | 'sync' = hasChanges
    ? 'commit'
    : !s.upstream
      ? 'publish'
      : hasPendingSync
        ? 'sync'
        : 'commit'
  const primaryDisabled = opBusy
    ? true
    : primaryMode === 'commit'
      ? !canCommit
      : !s.isRepo || !s.branch || s.loading
  const primaryBusy = remotePending !== ''
  const pendingLabel = remotePending ? t(remoteActionLabelKeys[remotePending]) : ''
  const primaryIdle = primaryMode === 'commit' && !hasChanges
  const primaryLabel = primaryBusy
    ? t('git.commitBar.primaryBusy', { label: pendingLabel })
    : primaryMode === 'commit'
      ? t('git.commitBar.commit')
      : primaryMode === 'publish'
        ? t('git.commitBar.publish')
        : t('git.commitBar.syncChanges')
  const primaryTitle = primaryBusy
    ? primaryLabel
    : opBusy
      ? t('git.commitBar.opBusy')
      : primaryIdle
        ? t('git.commitBar.cleanAndSynced')
        : primaryMode === 'commit'
          ? hasConflicts
            ? t('git.commitBar.hasConflicts')
            : hasChanges && stagedFilesOf(s).length === 0
              ? t('git.commitBar.commitAllHint')
              : t('git.commitBar.commitStagedHint')
          : primaryMode === 'publish'
            ? t('git.commitBar.publishHint')
            : t('git.commitBar.syncHint', { behind: s.behind ?? 0, ahead: s.ahead ?? 0 })

  /** 输入框随内容自动撑高，最高 10 行 */
  const autosize = (): void => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    // scrollHeight includes padding but not borders. Include both in the
    // border-box height so a single line doesn't clip or misalign the AI button.
    const style = getComputedStyle(el)
    const border = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
    const maxHeight = parseFloat(style.lineHeight) * 10 + padding + border
    el.style.height = `${Math.min(el.scrollHeight + border, maxHeight)}px`
  }
  useEffect(autosize, [s.commitMessage])

  const handleSuggest = async (): Promise<void> => {
    if (suggesting || suggestInFlight.current || opBusy || !hasChanges) return
    const release = store.beginSuggestion()
    if (!release) return
    suggestInFlight.current = true
    const revision = getCommitDraftRevision()
    const cwd = s.cwd
    setSuggesting(true)
    try {
      // 收集改动与调用模型须使用同一个已校验的工作区，后台读取不阻塞查看差异。
      const { target, res } = await store.readClient(
        async (client, target) => ({ target, res: await client.gitSuggestCommitMessage() }),
        { background: true }
      )
      const apply = (value: string): boolean => {
        assertGitTarget(target)
        if (getGitState().cwd !== cwd) return false
        if (getCommitDraftRevision() !== revision) {
          store.setCommitProposal(value)
          return false
        }
        setCommitMessage(value)
        store.setCommitProposal('')
        return true
      }
      if (!res.success) {
        toast.error(res.error ?? t('git.commitBar.suggestFailed'))
        return
      }
      // AI 增强：有改动上下文时让轻任务模型读 diff 生成更贴合的信息；
      // 失败（未配置模型 / 引擎不可用）时保留本地启发式文案，但明确告知用户，
      // 避免按钮看起来像没有执行任何操作。
      if (res.aiContext) {
        let aiError: string | null = null
        try {
          const suggestion = prepareCommitSuggestion(res.aiContext)
          const ai = await gitUtilityChat(target, {
            // 轻任务模型为空时跟随当前主对话模型；设置页的语义就是如此。
            model: settings.utilityModelId || settings.lastModelId || undefined,
            systemPrompt: suggestion.systemPrompt,
            userPrompt: suggestion.userPrompt,
            temperature: 0.2,
            // 推理模型的隐藏思考也占用输出预算。
            maxTokens: 4000
          })
          const cleaned = suggestion.clean(ai.text)
          if (cleaned) {
            apply(cleaned)
            return
          }
          aiError = t('git.commitBar.aiEmpty')
        } catch (err) {
          aiError = err instanceof Error ? err.message : t('git.commitBar.requestFailed')
        }
        if (res.message) {
          assertGitTarget(target)
          if (!apply(res.message)) return
          toast.warning(t('git.commitBar.aiFallbackWarning', { reason: aiError ?? t('git.commitBar.aiEmptyShort') }))
          return
        }
      }
      if (res.message) apply(res.message)
      else toast.error(t('git.commitBar.suggestFailed'))
    } catch (err) {
      if (mounted.current) toast.error(err instanceof Error ? err.message : t('git.commitBar.suggestFailed'))
    } finally {
      release()
      suggestInFlight.current = false
      if (mounted.current) setSuggesting(false)
    }
  }

  const handleCommit = async (): Promise<void> => {
    if (!canCommit) return
    const smart = stagedFilesOf(s).length === 0
    const res = await commit()
    if (res.success) toast.success(smart ? t('git.commitBar.committedAll') : t('git.commitBar.commitSucceeded'))
    else toast.error(res.error ?? t('git.commitBar.commitFailed'))
  }

  /** 口令用密码输入框承载，避免在重试远程操作时暴露明文。 */
  const requestSshPassphrase = (): Promise<string | null> =>
    new Promise((resolve) => setSshAsk({ resolve }))

  /** 分叉时弹「合并/变基/取消」Dialog 并 resolve 对应值（弹窗由 DivergedStrategyDialogHost 渲染） */
  const chooseStrategy: ChooseStrategy = (info) => pickDivergedStrategy(info.detail)

  const runRemote = async (action: GitRemoteAction): Promise<void> => {
    if (opBusy || remotePending) return
    setRemotePending(action)
    const cwd = s.cwd
    try {
      const result = await runGitRemoteAction(gitRemoteStore, action, {
        requestSshPassphrase,
        choosePullStrategy: () => chooseMergeStrategy(mergeStrategyStore, chooseStrategy)
      })
      if (gitRemoteStore.cwd === cwd && (action === 'sync' || action === 'pull')) {
        await forceRefreshGit()
      }
      if (!result) return
      if (result.success) toast.success(t('git.remote.actionCompleted', { label: t(remoteActionLabelKeys[action]) }))
      else toast.error(result.error ?? t('git.remote.actionFailed', { label: t(remoteActionLabelKeys[action]) }))
    } finally {
      setRemotePending('')
    }
  }

  const handlePrimary = (): void => {
    if (primaryMode === 'commit') void handleCommit()
    else void runRemote(primaryMode === 'publish' ? 'publish' : 'sync')
  }

  const committingAny = ((): boolean => {
    if (s.committing || opBusy) return true
    if (primaryMode !== 'commit') return false
    return !canCommit && !(changeCountOf(s) > 0 && s.commitMessage.trim().length > 0)
  })()

  const runSimple = async (
    action: () => Promise<{ success: boolean; error?: string }>,
    ok: string
  ): Promise<void> => {
    const res = await action()
    if (res.success) toast.success(ok)
    else toast.error(res.error ?? t('git.common.operationFailed'))
  }

  const menuItems: ContextMenuItem[] =
    primaryMode === 'commit'
      ? [          {
            id: 'commit',
            label: t('git.commitBar.menuCommitStaged'),
            disabled: opBusy || !canCommitStaged,
            onSelect: () => void runSimple(commitStaged, t('git.commitBar.commitSucceeded'))
          },
          {
            id: 'commitAll',
            label: t('git.commitBar.menuCommitAll'),
            disabled: opBusy || changeCountOf(s) === 0 || !s.commitMessage.trim(),
            onSelect: () => void runSimple(commitAll, t('git.commitBar.committedAll'))
          },
          {
            id: 'commitPush',
            label: t('git.commitBar.menuCommitPush'),
            separatorBefore: true,
            disabled: opBusy || !hasChanges,
            onSelect: () => {
              void (async () => {
                const c = await commit()
                if (!c.success) return toast.error(c.error ?? t('git.commitBar.commitFailed'))
                const p = await push()
                if (p.success) toast.success(t('git.commitBar.committedAndPushed'))
                else toast.error(p.error ?? t('git.commitBar.pushFailed'))
              })()
            }
          },
          {
            id: 'commitSync',
            label: t('git.commitBar.menuCommitSync'),
            disabled: opBusy || !hasChanges,
            onSelect: () => {
              void (async () => {
                const c = await commit()
                if (!c.success) return toast.error(c.error ?? t('git.commitBar.commitFailed'))
                await runRemote('sync')
              })()
            }
          },
          {
            id: 'amend',
            label: t('git.commitBar.menuAmend'),
            separatorBefore: true,
            disabled: opBusy,
            onSelect: () => void runSimple(() => commitAmend(), t('git.commitBar.amended'))
          },
          {
            id: 'undo',
            label: t('git.commitBar.menuUndo'),
            disabled: opBusy,
            onSelect: () => void runSimple(undoCommit, t('git.commitBar.undone'))
          },
          { id: 'empty', label: t('git.commitBar.menuEmpty'), disabled: opBusy, onSelect: () => setEmptyAsk(true) }
        ]
      : [
          {
            id: 'sync',
            label: t('git.commitBar.menuSync'),
            disabled: opBusy || !s.upstream,
            onSelect: () => void runRemote('sync')
          },
          {
            id: 'pull',
            label: t('git.commitBar.menuPull'),
            disabled: opBusy || !s.upstream,
            onSelect: () => void runRemote('pull')
          },
          {
            id: 'push',
            label: s.upstream ? t('git.commitBar.menuPush') : t('git.commitBar.menuPublish'),
            disabled: opBusy,
            onSelect: () => void runRemote(s.upstream ? 'push' : 'publish')
          }
        ]

  useEffect(() => {
    const availability: GitCommitMenuAvailability = {
      commitStaged: !opBusy && canCommitStaged,
      commitAll: !opBusy && changeCountOf(s) > 0 && Boolean(s.commitMessage.trim()),
      fetch: !opBusy && !remotePending && s.loaded && s.isRepo,
      pull: !opBusy && !remotePending && s.loaded && s.isRepo && Boolean(s.upstream),
      push: !opBusy && !remotePending && s.loaded && s.isRepo,
      sync: !opBusy && !remotePending && s.loaded && s.isRepo && Boolean(s.upstream),
      publish: !opBusy && !remotePending && s.loaded && s.isRepo && Boolean(s.branch) && !s.upstream
    }
    const notify = menuCallbackRef.current
    notify?.(availability, {
      commitStaged: () => runSimple(commitStaged, t('git.commitBar.commitSucceeded')),
      commitAll: () => runSimple(commitAll, t('git.commitBar.committedAll')),
      fetch: () => runRemote('fetch'), pull: () => runRemote('pull'), push: () => runRemote('push'),
      sync: () => runRemote('sync'), publish: () => runRemote('publish')
    })
    return () => { notify?.(null, null) }
  }, [opBusy, canCommitStaged, s.files, s.commitMessage, s.loaded, s.isRepo, s.upstream, s.branch, remotePending])

  return (
    <div className="git-commitbar">
      <div className="git-commitbar__input-wrap">
        <textarea
          ref={inputRef}
          className="git-commitbar__input ui-input"
          rows={1}
          value={s.commitMessage}
          placeholder={t('git.commitBar.messagePlaceholder')}
          aria-label={t('git.commitBar.messagePlaceholder')}
          onChange={(event) => setCommitMessage(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              if (primaryMode === 'commit') void handleCommit()
            }
          }}
        />
        <button
          type="button"
          className="git-commitbar__ai"
          disabled={suggesting || opBusy || !hasChanges}
          aria-busy={suggesting || s.operation === 'suggestion'}
          title={hasChanges ? t('git.commitBar.aiSuggestTitle') : t('git.commitBar.aiSuggestDisabledTitle')}
          onClick={() => void handleSuggest()}
        >
          {suggesting || s.operation === 'suggestion' ? (
            <Spinner size={14} />
          ) : (
            <Icon name="sparkles" size={16} />
          )}
        </button>
      </div>

      {s.commitProposal ? (
        <div className="git-commitbar__proposal" role="status">
          <span>{t('git.commitBar.proposalBanner')}</span>
          <pre>{s.commitProposal}</pre>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setCommitMessage(s.commitProposal)
              store.setCommitProposal('')
            }}
          >
            {t('git.commitBar.applyProposal')}
          </button>
          <button type="button" className="btn" onClick={() => store.setCommitProposal('')}>
            {t('git.commitBar.keepDraft')}
          </button>
        </div>
      ) : null}

      <div className="git-commitbar__actions">
        <button
          type="button"
          className="git-commitbar__primary"
          disabled={primaryDisabled}
          title={primaryTitle}
          onClick={handlePrimary}
        >
          <Icon
            name={
              primaryMode === 'commit'
                ? 'check'
                : primaryMode === 'publish'
                  ? 'cloud-upload-outline'
                  : 'sync'
            }
            size={16}
          />
          {primaryLabel}
        </button>
        <button
          type="button"
          className="git-commitbar__more"
          disabled={committingAny}
          title={t('git.commitBar.moreActions')}
          onClick={(event) => setMenu({ x: event.clientX, y: event.clientY })}
        >
          <Icon name="chevron" size={16} />
        </button>
      </div>

      {menu ? (
        <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} />
      ) : null}

      {sshAsk ? (
        <PromptDialog
          title={t('git.ssh.loadKeyTitle')}
          className="git-dialog"
          width={480}
          inputType="password"
          label={t('git.ssh.loadKeyLabel')}
          confirmLabel={t('git.ssh.loadAndRetry')}
          validate={(v) => (v ? null : t('git.ssh.enterPassphrase'))}
          onConfirm={(v) => sshAsk.resolve(v)}
          onClose={() => {
            sshAsk.resolve(null)
            setSshAsk(null)
          }}
        />
      ) : null}

      {emptyAsk ? (
        <PromptDialog
          title={t('git.commitBar.emptyCommitTitle')}
          className="git-dialog"
          width={480}
          label={t('git.commitBar.messagePlaceholder')}
          confirmLabel={t('git.commitBar.createEmptyCommit')}
          onConfirm={async (msg) => {
            const res = await commitEmpty(msg)
            if (!res.success) throw new Error(res.error ?? t('git.commitBar.emptyCommitFailed'))
            toast.success(t('git.commitBar.emptyCommitCreated'))
          }}
          onClose={() => setEmptyAsk(false)}
        />
      ) : null}
    </div>
  )
}
