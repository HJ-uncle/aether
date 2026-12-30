import { useCallback, useEffect, useState, type JSX } from 'react'
import type { GitOutputEntry } from '@shared/git-types'
import { Dialog } from '@renderer/ui/Dialog'
import { Icon } from '@renderer/ui/icons'
import { writeClipboardText } from '@renderer/core/clipboard'
import { toast } from '@renderer/core/toast'
import { clearRendererGitOutput, listRendererGitOutput } from '@renderer/core/git/git-output-store'
import { formatTime, useT } from '@renderer/core/i18n'
import './git-output-dialog.css'

export function GitOutputDialog({
  open,
  cwd,
  onClose
}: {
  open: boolean
  cwd?: string
  onClose: () => void
}): JSX.Element | null {
  const t = useT()
  const [entries, setEntries] = useState<GitOutputEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [copied, setCopied] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const merged: GitOutputEntry[] = [...listRendererGitOutput(cwd || undefined)]
      const api = window.aether?.git
      if (api?.outputList) {
        const res = await api.outputList(cwd || undefined)
        if (res.success && Array.isArray(res.entries)) {
          merged.push(...res.entries)
        }
      }
      merged.sort((a, b) => b.timestamp - a.timestamp || b.id - a.id)
      setEntries(merged)
    } finally {
      setLoading(false)
    }
  }, [cwd])

  useEffect(() => {
    if (!open) return
    void load()
  }, [open, load])

  const handleClear = async (): Promise<void> => {
    clearRendererGitOutput(cwd || undefined)
    const api = window.aether?.git
    if (api?.outputClear) await api.outputClear(cwd || undefined)
    setEntries([])
  }

  const handleCopy = async (): Promise<void> => {
    const text = entries
      .map((item) =>
        `[${formatTime(item.timestamp)}] [${item.ok ? 'OK' : 'ERR'} ${item.durationMs}ms] ${item.command}` +
        (item.stderr ? `\n${item.stderr}` : '')
      )
      .join('\n\n')
    try {
      await writeClipboardText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      toast.error(t('git.common.copyFailed'))
    }
  }

  return (
    <Dialog
      open={open}
      title={t('git.output.title')}
      hideHeader
      width="min(760px, 92vw)"
      className="git-output-dialog-modal"
      onClose={onClose}
    >
      <div className="git-output-dialog">
        <header className="git-output-dialog__header">
          <div className="git-output-dialog__title">
            <Icon name="terminal" size={15} />
            <strong>{t('git.output.title')}</strong>
            <span className="git-output-dialog__count">{t('git.output.count', { count: entries.length })}</span>
          </div>
          <div className="git-output-dialog__actions">
            <button type="button" className="btn" onClick={() => void load()} disabled={loading}>
              {t('git.output.refresh')}
            </button>
            <button type="button" className="btn" onClick={() => void handleCopy()} disabled={entries.length === 0}>
              {copied ? t('git.output.copied') : t('git.output.copy')}
            </button>
            <button type="button" className="btn" onClick={() => void handleClear()} disabled={entries.length === 0}>
              {t('git.output.clear')}
            </button>
            <button type="button" className="git-output-dialog__close" aria-label={t('git.common.close')} onClick={onClose}>
              <Icon name="close" size={14} />
            </button>
          </div>
        </header>
        <div className="git-output-dialog__body">
          {entries.length === 0 ? (
            <div className="git-output-dialog__empty">{t('git.output.empty')}</div>
          ) : (
            entries.map((item) => (
              <div
                key={item.id}
                className={`git-output-dialog__row${item.ok ? '' : ' git-output-dialog__row--error'}`}
              >
                <div className="git-output-dialog__meta">
                  <span className="git-output-dialog__time">{formatTime(item.timestamp)}</span>
                  <span className={`git-output-dialog__badge${item.ok ? ' is-ok' : ' is-err'}`}>
                    {item.ok ? 'OK' : 'ERR'}
                  </span>
                  <span className="git-output-dialog__duration">{item.durationMs}ms</span>
                  <code className="git-output-dialog__cmd">{item.command}</code>
                </div>
                {item.stderr && <pre className="git-output-dialog__stderr">{item.stderr}</pre>}
              </div>
            ))
          )}
        </div>
      </div>
    </Dialog>
  )
}
