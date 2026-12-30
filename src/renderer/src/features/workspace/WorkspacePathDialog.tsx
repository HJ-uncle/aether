import { useId, useRef, useState, type JSX } from 'react'
import { Dialog } from '@renderer/ui/Dialog'
import { useMotionDismiss } from '@renderer/ui/MotionPresence'
import { Select } from '@renderer/ui/Select'
import { validSessionWorkspacePath } from './workspace-history'
import { useT } from '@renderer/core/i18n'

export function WorkspacePathDialog({ action, title, history, onConfirm, onClose }: {
  action: 'open' | 'add' | '打开新工作区' | '添加工作区'
  title?: string
  history: readonly { path: string }[]
  onConfirm: (path: string) => void | Promise<void>
  onClose: () => void
}): JSX.Element {
  const t = useT()
  const isAdd = action === 'add' || action === '添加工作区'
  const resolvedTitle = title ?? (isAdd ? t('workspace.pathDialog.titleAdd') : t('app.view.openNewWorkspace'))
  const { show, close } = useMotionDismiss(onClose)
  const formId = useId()
  const submitting = useRef(false)
  const [busy, setBusy] = useState(false)
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const matchedHistory = history.some(item => item.path === value) ? value : ''
  const changePath = (path: string): void => {
    setValue(path)
    setError(null)
  }
  const submit = async (): Promise<void> => {
    if (submitting.current) return
    const root = value.trim()
    if (!validSessionWorkspacePath(root)) {
      setError(t('workspace.pathDialog.invalidPath'))
      return
    }
    submitting.current = true
    setBusy(true)
    setError(null)
    try {
      await onConfirm(root)
      close()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('workspace.pathDialog.useFailed'))
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }
  return <Dialog title={resolvedTitle} open={show} closeDisabled={busy} onClose={close} footer={<>
    <button type="button" className="btn" disabled={busy} onClick={close}>{t('workspace.pathDialog.cancel')}</button>
    <button type="submit" form={formId} className="btn btn--primary" disabled={busy || !value.trim()}>
      {busy ? t('workspace.pathDialog.busy') : isAdd ? t('workspace.pathDialog.confirmAdd') : t('workspace.pathDialog.confirmOpen')}
    </button>
  </>}>
    <form id={formId} onSubmit={event => { event.preventDefault(); void submit() }}>
      <label className="field">
        <span className="field__label">{t('workspace.pathDialog.remotePathLabel')}</span>
        <input className="field__input" type="text" dir="ltr" value={value} placeholder={t('workspace.pathDialog.remotePathPlaceholder')}
          disabled={busy} onChange={event => changePath(event.target.value)} />
      </label>
      {history.length > 0 && <div className="field">
        <span className="field__label">{t('workspace.pathDialog.recentLabel')}</span>
        <Select
          className="field__select field__select--ltr"
          ariaLabel={t('workspace.pathDialog.recentLabel')}
          title={matchedHistory || t('workspace.pathDialog.recentPlaceholder')}
          value={matchedHistory}
          triggerLabel={matchedHistory ? undefined : t('workspace.pathDialog.recentPlaceholder')}
          disabled={busy}
          width={360}
          options={history.map(({ path }) => ({ value: path, label: path }))}
          onChange={changePath}
        />
      </div>}
      <p className="field__hint">{isAdd
        ? t('workspace.pathDialog.hintAdd')
        : t('workspace.pathDialog.hintOpen')}</p>
      {error && <div className="notice notice--error" role="alert">{error}</div>}
    </form>
  </Dialog>
}
