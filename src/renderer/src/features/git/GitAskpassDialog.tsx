import { useEffect, useRef, useState, type FormEvent, type JSX } from 'react'
import { Dialog } from '@renderer/ui/Dialog'
import { Icon } from '@renderer/ui/icons'
import { useT } from '@renderer/core/i18n'

interface AskpassPrompt {
  requestId: string
  prompt: string
  kind: 'username' | 'password' | 'ssh-passphrase' | 'ssh-host-key' | 'other'
  secret: boolean
}

function titleKeyForKind(kind: AskpassPrompt['kind']): string {
  switch (kind) {
    case 'username': return 'git.askpass.usernameTitle'
    case 'password': return 'git.askpass.passwordTitle'
    case 'ssh-passphrase': return 'git.askpass.sshPassphraseTitle'
    case 'ssh-host-key': return 'git.askpass.sshHostKeyTitle'
    default: return 'git.askpass.defaultTitle'
  }
}

export function GitAskpassDialog(): JSX.Element | null {
  const t = useT()
  const [current, setCurrent] = useState<AskpassPrompt | null>(null)
  const [value, setValue] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const dispose = window.aether?.git?.onAskpassPrompt?.((req) => {
      setValue('')
      setCurrent(req)
    })
    return () => dispose?.()
  }, [])

  useEffect(() => {
    if (!current) return
    inputRef.current?.focus()
  }, [current])

  const submit = (e: FormEvent): void => {
    if (!current) return
    e.preventDefault()
    void window.aether?.git?.replyAskpass?.(current.requestId, value)
    setValue('')
    setCurrent(null)
  }

  const cancel = (): void => {
    if (!current) return
    void window.aether?.git?.replyAskpass?.(current.requestId, null)
    setValue('')
    setCurrent(null)
  }

  return (
    <Dialog
      open={Boolean(current)}
      title={current ? t(titleKeyForKind(current.kind)) : t('git.askpass.defaultTitle')}
      hideHeader
      width="min(440px, 92vw)"
      className="git-output-dialog-modal"
      onClose={cancel}
    >
      {current ? (
        <form
          className="git-output-dialog"
          style={{ height: 'auto' }}
          onSubmit={submit}
        >
          <header className="git-output-dialog__header">
            <div className="git-output-dialog__title">
              <Icon name="terminal" size={14} />
              <strong>{t(titleKeyForKind(current.kind))}</strong>
            </div>
            <button type="button" className="git-output-dialog__close" aria-label={t('git.common.cancel')} onClick={cancel}>
              <Icon name="close" size={14} />
            </button>
          </header>
          <div className="git-output-dialog__body" style={{ fontFamily: 'inherit', padding: '14px' }}>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 10, wordBreak: 'break-word' }}>
              {current.prompt || t('git.askpass.promptFallback')}
            </div>
            <input
              ref={inputRef}
              type={current.secret ? 'password' : 'text'}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={current.kind === 'ssh-host-key' ? t('git.askpass.sshHostKeyPlaceholder') : t('git.askpass.placeholder')}
              style={{
                width: '100%',
                padding: '7px 10px',
                borderRadius: 6,
                border: '1px solid var(--border-subtle)',
                background: 'var(--bg-input, var(--bg-surface))',
                color: 'var(--text-primary)',
                fontSize: 13,
                boxSizing: 'border-box'
              }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
              <button type="button" className="btn" onClick={cancel}>{t('git.common.cancel')}</button>
              <button type="submit" className="btn btn-primary">{t('git.common.confirm')}</button>
            </div>
          </div>
        </form>
      ) : null}
    </Dialog>
  )
}
