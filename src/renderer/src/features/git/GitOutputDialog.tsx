import { useCallback, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import type { GitOutputEntry } from '@shared/git-types'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { Dialog } from '@renderer/ui/Dialog'
import { Icon } from '@renderer/ui/icons'
import { IssueNotice } from '@renderer/ui/IssueNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { writeClipboardText } from '@renderer/core/clipboard'
import { issueDiagnostic } from '@renderer/core/errors/issue-diagnostics'
import { toast } from '@renderer/core/toast'
import { clearRendererGitOutput, listRendererGitOutput } from '@renderer/core/git/git-output-store'
import { formatTime, useT } from '@renderer/core/i18n'
import './git-output-dialog.css'

interface OutputState {
  local: GitOutputEntry[]
  main: GitOutputEntry[]
  status: 'loading' | 'ready' | 'loadFailed' | 'clearing' | 'clearFailed'
  diagnostic?: string
}

const initialState: OutputState = { local: [], main: [], status: 'loading' }

async function listMainOutput(cwd?: string): Promise<GitOutputEntry[]> {
  const result = await window.aether?.git?.outputList?.(cwd)
  if (!result?.success || !Array.isArray(result.entries)) throw new Error(result?.error)
  return result.entries
}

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
  const [state, setState] = useState(initialState)
  const request = useRef(0)
  const entries = useMemo(() => [...state.local, ...state.main].sort(
    (a, b) => b.timestamp - a.timestamp || b.id - a.id
  ), [state.local, state.main])
  const busy = state.status === 'loading' || state.status === 'clearing'
  const clearFailed = state.status === 'clearFailed'
  const hasEntries = entries.length > 0

  const load = useCallback(async (reset = false) => {
    const id = ++request.current
    setState(prev => reset ? initialState : { ...prev, status: 'loading' })
    const [local, main] = await Promise.allSettled([
      Promise.resolve().then(() => listRendererGitOutput(cwd || undefined)),
      listMainOutput(cwd || undefined)
    ])
    if (id !== request.current) return
    const failure = [local, main].find(result => result.status === 'rejected')
    // Replace each source independently so a failed refresh keeps its last known records.
    setState(prev => ({
      local: local.status === 'fulfilled' ? local.value : prev.local,
      main: main.status === 'fulfilled' ? main.value : prev.main,
      status: failure ? 'loadFailed' : 'ready',
      diagnostic: failure && issueDiagnostic(failure.reason)
    }))
  }, [cwd])

  useLayoutEffect(() => {
    if (open) void load(true)
    return () => { request.current++ }
  }, [open, load])

  const handleClear = async (): Promise<void> => {
    const id = request.current
    const confirmed = await confirmDialog({
      title: t('git.output.clearTitle'),
      body: cwd && cwd !== '.' ? t('git.output.clearBody', { cwd }) : t('git.output.clearAllBody'),
      confirmText: t('git.output.clear'),
      danger: true,
      className: 'git-dialog'
    })
    if (!confirmed || request.current !== id) return
    setState(prev => ({ ...prev, status: 'clearing' }))
    try {
      const result = await window.aether?.git?.outputClear?.(cwd || undefined)
      if (request.current !== id) return
      if (!result?.success) throw new Error(result?.error)
      clearRendererGitOutput(cwd || undefined)
      setState({ ...initialState, status: 'ready' })
    } catch (error) {
      if (request.current !== id) return
      setState(prev => ({ ...prev, status: 'clearFailed', diagnostic: issueDiagnostic(error) }))
    }
  }

  const handleCopy = async (): Promise<void> => {
    const id = request.current
    const text = entries
      .map((item) =>
        `[${formatTime(item.timestamp)}] [${item.ok ? 'OK' : 'ERR'} ${item.durationMs}ms] ${item.command}` +
        (item.stderr ? `\n${item.stderr}` : '')
      )
      .join('\n\n')
    try {
      await writeClipboardText(text)
      if (request.current === id) toast.success(t('git.output.copied'))
    } catch {
      if (request.current === id) toast.error(t('git.common.copyFailed'))
    }
  }

  return (
    <Dialog
      open={open}
      title={t('git.output.title')}
      hideHeader
      width="min(760px, 92vw)"
      className="git-output-dialog-modal"
      closeDisabled={state.status === 'clearing'}
      onClose={onClose}
    >
      <div className="git-output-dialog">
        <header className="git-output-dialog__header">
          <div className="git-output-dialog__title">
            <Icon name="terminal" size={15} />
            <strong>{t('git.output.title')}</strong>
            {hasEntries && <span className="git-output-dialog__count">{t('git.output.count', { count: entries.length })}</span>}
          </div>
          <div className="git-output-dialog__actions">
            <button type="button" className="btn btn--sm" onClick={() => void load()} disabled={busy}>
              {state.status === 'loadFailed' ? t('git.common.retry') : t('git.output.refresh')}
            </button>
            <button type="button" className="btn btn--sm" onClick={() => void handleCopy()} disabled={!hasEntries || busy}>
              {t('git.output.copy')}
            </button>
            <button type="button" className="btn btn--sm btn--danger-ghost" onClick={() => void handleClear()} disabled={!hasEntries || state.status !== 'ready'}>
              {t('git.output.clear')}
            </button>
            <button type="button" className="modal__close" aria-label={t('git.common.close')} disabled={state.status === 'clearing'} onClick={onClose}>
              <Icon name="close" size={16} />
            </button>
          </div>
        </header>
        {busy && <div className="git-output-dialog__status" role="status">
          <Spinner />{state.status === 'clearing' ? t('git.output.clearing') : t('git.output.loading')}
        </div>}
        {(state.status === 'loadFailed' || clearFailed) && <IssueNotice issue={{
          kind: clearFailed ? 'unconfirmed' : 'unknown',
          level: 'action',
          recovery: clearFailed ? 'reconcile' : 'read',
          message: clearFailed ? t('git.output.clearFailed') : hasEntries ? t('git.output.partial') : t('git.output.loadFailed'),
          diagnostic: state.diagnostic
        }} />}
        <div className="git-output-dialog__body" aria-busy={busy}>
          {!hasEntries && state.status === 'ready' && (
            <div className="git-output-dialog__status" role="status">{t('git.output.empty')}</div>
          )}
          {entries.map((item) => (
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
          ))}
        </div>
      </div>
    </Dialog>
  )
}
