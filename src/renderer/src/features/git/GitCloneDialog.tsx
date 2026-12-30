/**
 * Git 面板「克隆仓库」URL 输入弹窗
 *
 * 仅负责收集与校验仓库地址；确认后由克隆流程（git-clone-flow.runCloneFlow）
 * 接力目录选择与克隆执行。弹窗显隐由 useGitCloneFlow().dialogVisible 驱动。
 * 挂载一次即可（GitChangesPanel 或应用根部）。
 */
import { useId, useState, type JSX } from 'react'
import { Dialog } from '@renderer/ui/Dialog'
import { useMotionPresence } from '@renderer/ui/MotionPresence'
import {
  closeCloneDialog,
  resetCloneProgress,
  runCloneFlow,
  useGitCloneFlow
} from '@renderer/core/git/git-clone-flow'
import { useT } from '@renderer/core/i18n'

/** 容忍直接粘贴整条 `git clone <url>` 命令并自动清洗前缀 */
function cleanUrl(raw: string): string {
  return raw.trim().replace(/^git\s+clone\s+/i, '')
}

/** 轻校验：https/ssh/git/file 协议、scp 形式、或本地路径 */
const URL_SHAPE =
  /^(?:(?:https?|ssh|git|file):\/\/|git@)[^\s]+$|^[A-Za-z]:[\\/][^\s]+$|^[\\/][^\s]+$/

export function GitCloneDialog(): JSX.Element | null {
  const t = useT()
  const { dialogVisible, stage } = useGitCloneFlow()
  const [url, setUrl] = useState('')
  const [validationError, setValidationError] = useState('')
  const [busy, setBusy] = useState(false)
  const hintId = useId()
  const errorId = useId()
  const motion = useMotionPresence(dialogVisible, { onExited: () => { setUrl(''); setValidationError('') } })

  if (!motion.present) return null

  const cleaned = cleanUrl(url)
  const canSubmit = URL_SHAPE.test(cleaned) && !busy

  const close = (): void => {
    closeCloneDialog()
  }

  const handleConfirm = async (): Promise<void> => {
    if (busy || stage !== 'idle') return
    if (!cleaned) {
      setValidationError(t('git.clone.urlRequired'))
      return
    }
    if (!URL_SHAPE.test(cleaned)) {
      setValidationError(t('git.clone.urlInvalid'))
      return
    }
    setBusy(true)
    setValidationError('')
    resetCloneProgress()
    try {
      await runCloneFlow(cleaned)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={dialogVisible}
      closeDisabled={busy || stage !== 'idle'}
      title={t('git.clone.title')}
      className="git-dialog git-clone-dialog"
      width={440}
      onClose={close}
      footer={
        <>
          <button type="button" className="btn" disabled={busy || stage !== 'idle'} onClick={close}>
            {t('git.common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={!canSubmit}
            onClick={() => void handleConfirm()}
          >
            {t('git.clone.action')}
          </button>
        </>
      }
    >
      <div id={hintId} className="git-clone__hint">
        {t('git.clone.hintBefore')} <code>git clone &lt;url&gt;</code> {t('git.clone.hintAfter')}
      </div>
      <label className="field">
        <span className="field__label">{t('git.clone.urlLabel')}</span>
        <input
          type="text"
          autoComplete="off"
          spellCheck={false}
          aria-describedby={`${hintId}${validationError ? ` ${errorId}` : ''}`}
          aria-invalid={Boolean(validationError)}
          className={`field__input${validationError ? ' git-clone__input--invalid' : ''}`}
          placeholder="https://github.com/user/repo.git"
          value={url}
          onChange={(event) => {
            setUrl(event.target.value)
            setValidationError('')
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter') {
              event.preventDefault()
              void handleConfirm()
            }
          }}
        />
      </label>
      {validationError ? <div id={errorId} className="notice notice--error" role="alert">{validationError}</div> : null}
    </Dialog>
  )
}
