import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { Icon, type IconName } from '@renderer/ui/icons'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { toast } from '@renderer/core/toast'
import { getEngineSource } from '@renderer/core/engine/source'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import { copyUserMessage } from '../conversation/shared/user-message-clipboard'
import type { useSessionController, SessionUserMessageAction } from './runtime'
import { useT, type CoreMessageKey } from '@renderer/core/i18n'

type SessionController = ReturnType<typeof useSessionController>

const actionDefs: Array<{ id: SessionUserMessageAction; nameKey: CoreMessageKey; icon: IconName; detailKey: CoreMessageKey }> = [
  { id: 'add', nameKey: 'sessions.message.add', icon: 'plus', detailKey: 'sessions.message.addDetail' },
  { id: 'retry', nameKey: 'sessions.message.retry', icon: 'restart', detailKey: 'sessions.message.retryDetail' },
  { id: 'edit', nameKey: 'sessions.message.edit', icon: 'file-edit-outline', detailKey: 'sessions.message.editDetail' },
  { id: 'revert', nameKey: 'sessions.message.revert', icon: 'undo', detailKey: 'sessions.message.revertDetail' }
]

const confirmationKeys: Record<Exclude<SessionUserMessageAction, 'add'>, { titleKey: CoreMessageKey; bodyKey: CoreMessageKey; confirmKey: CoreMessageKey }> = {
  retry: { titleKey: 'sessions.message.retry', bodyKey: 'sessions.message.retryConfirmBody', confirmKey: 'sessions.message.retry' },
  edit: { titleKey: 'sessions.message.edit', bodyKey: 'sessions.message.editConfirmBody', confirmKey: 'sessions.message.editConfirmBtn' },
  revert: { titleKey: 'sessions.message.revert', bodyKey: 'sessions.message.revertConfirmBody', confirmKey: 'sessions.message.revert' },
  delete: { titleKey: 'sessions.message.deleteTurn', bodyKey: 'sessions.message.deleteTurnConfirmBody', confirmKey: 'sessions.actions.delete' }
}

type MessageActionProps = {
  taskId: string; messageId: string; canMutate: boolean; busy: boolean
  onAction: SessionController['userMessageAction']
}

function useMessageAction({ taskId, messageId, canMutate, busy, onAction }: MessageActionProps, regenerate = false) {
  const t = useT()
  const [working, setWorking] = useState(false)
  const flight = useRef(false)
  const viewRevision = useRef(0)
  useLayoutEffect(() => () => { viewRevision.current++ }, [taskId, messageId])
  const run = async (action: SessionUserMessageAction): Promise<void> => {
    if (flight.current || busy || (action !== 'add' && !canMutate)) return
    const source = getEngineSource(), revision = viewRevision.current
    flight.current = true
    setWorking(true)
    try {
      // Revert reads its authoritative scope before showing one confirmation.
      if (action !== 'add' && action !== 'revert') {
        const confirmation = regenerate && action === 'retry' ? {
          title: t('sessions.message.regenerate'), confirmText: t('sessions.message.regenerate'),
          body: t('sessions.message.regenerateConfirmBody')
        } : {
          title: t(confirmationKeys[action].titleKey),
          body: t(confirmationKeys[action].bodyKey),
          confirmText: t(confirmationKeys[action].confirmKey)
        }
        if (!await confirmDialog({ ...confirmation, danger: true })) return
      }
      // A modal can outlive its conversation; the latest controller callback
      // must never redirect that old confirmation into another engine or view.
      if (source !== getEngineSource() || revision !== viewRevision.current) return
      if (await onAction(taskId, messageId, action)) {
        if (action === 'add') toast.success(t('sessions.message.addedToast'))
        else if (action === 'edit') toast.success(t('sessions.message.editedToast'))
        else if (action === 'revert') toast.success(t('sessions.message.revertedToast'))
      }
    } catch (error) { toast.error(error instanceof Error ? error.message : String(error)) }
    finally { flight.current = false; setWorking(false) }
  }
  return { working, run }
}

export function RestorePromptButton(props: MessageActionProps): JSX.Element {
  const t = useT()
  const { working, run } = useMessageAction(props)
  return <button type="button" className="btn btn--xs" title={t('sessions.message.addDetail')}
    disabled={working || props.busy || !props.canMutate} onClick={() => void run('add')}>
    {t('artifacts.image.restorePrompt')}
  </button>
}

export function SessionRegenerateReplyButton(props: MessageActionProps): JSX.Element {
  const t = useT()
  const { working, run } = useMessageAction(props, true)
  return <button type="button" className="message__action" aria-label={t('sessions.message.regenerate')} aria-busy={working || props.busy}
    title={t('sessions.message.regenerateDetail')}
    disabled={working || props.busy || !props.canMutate} onClick={() => void run('retry')}>
    <Icon name="restart" size={15} aria-hidden="true" />
  </button>
}

export function UserMessageActions({
  content,
  workspaceRoot,
  attachments,
  readOnly = false,
  ...props
}: MessageActionProps & {
  content: string
  workspaceRoot?: string | null
  attachments?: readonly ChatAttachment[]
  readOnly?: boolean
}): JSX.Element {
  const t = useT()
  const { working, run } = useMessageAction(props)
  const { busy, canMutate } = props
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(copyTimer.current), [])
  const copy = async (): Promise<void> => {
    try {
      await copyUserMessage(content, { sessionId: props.taskId, workspaceRoot, attachments })
      setCopied(true)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopied(false), 1800)
    } catch { toast.error(t('sessions.message.copyFailed')) }
  }
  return <div className="work-message__actions" role="group" aria-label={t('sessions.message.actionsAria')} aria-busy={working || busy}>
    {!readOnly && actionDefs.map(action => <button key={action.id} type="button" className="message__action"
      title={t(action.detailKey)} aria-label={t(action.nameKey)} disabled={working || busy || (action.id !== 'add' && !canMutate)}
      onClick={() => void run(action.id)}><Icon name={action.icon} size={15} aria-hidden="true" /></button>)}
    <button type="button" className="message__action" title={copied ? t('sessions.message.copied') : t('sessions.message.copyBody')} aria-label={t('sessions.message.copy')}
      onClick={() => void copy()}><Icon name={copied ? 'check' : 'copy'} size={15} aria-hidden="true" /></button>
    {!readOnly && <button type="button" className="message__action message__action--danger" title={t('sessions.message.deleteTurnDetail')}
      aria-label={t('sessions.message.deleteTurn')} disabled={working || busy || !canMutate} onClick={() => void run('delete')}>
      <Icon name="trash" size={15} aria-hidden="true" />
    </button>}
  </div>
}
