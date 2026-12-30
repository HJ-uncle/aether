import { useEffect, useId, useLayoutEffect, useRef, useState, type JSX } from 'react'
import type { RemoteAuthCredential } from '@shared/ipc'
import { useT } from '@renderer/core/i18n'
import { IconButton } from '@renderer/ui/ui-primitives'
import './engine-credentials.css'

type Kind = 'instance' | RemoteAuthCredential['type']
type Feedback = 'idle' | 'copied' | 'manual' | 'revealed' | 'unavailable'
interface CredentialInputProps {
  kind: Kind
  value?: string
  generated?: boolean
  placeholder: string
  canRemove: boolean
  disabled: boolean
  personalAccount?: boolean
  readError: boolean
  edit: (value: string | undefined, generated?: boolean) => void
}

/** Only this edit's draft reaches the input or clipboard. Stored secrets are never requested. */
export function CredentialInput({
  kind,
  value,
  generated,
  placeholder,
  canRemove,
  disabled,
  personalAccount,
  readError,
  edit
}: CredentialInputProps): JSX.Element {
  const t = useT()
  const instance = kind === 'instance'
  const [feedback, setFeedback] = useState<Feedback>('idle')
  const input = useRef<HTMLInputElement>(null),
    attempt = useRef(0),
    hintId = useId()
  const editable = !disabled && !personalAccount,
    revealed = editable && !!value && !!generated && feedback === 'revealed'
  // Ignore a clipboard result from a different address, type, revision or discarded edit.
  useLayoutEffect(
    () => () => {
      attempt.current++
    },
    []
  )
  useLayoutEffect(() => {
    const field = input.current
    if (!revealed || !field) return
    // The dialog handles Escape during document capture, before an input's React handler.
    // Give only this temporary, focused reveal the first Escape; normal dialog dismissal is unchanged.
    const conceal = (event: KeyboardEvent): void => {
      if (
        event.target !== field ||
        event.key !== 'Escape' ||
        event.isComposing ||
        event.keyCode === 229
      )
        return
      event.preventDefault()
      event.stopPropagation()
      setFeedback('manual')
    }
    window.addEventListener('keydown', conceal, true)
    field.focus()
    field.select()
    return () => window.removeEventListener('keydown', conceal, true)
  }, [revealed])
  useEffect(() => {
    if (feedback !== 'revealed' && feedback !== 'copied') return
    const timer = window.setTimeout(
      () => setFeedback(feedback === 'revealed' ? 'manual' : 'idle'),
      feedback === 'revealed' ? 15_000 : 2_000
    )
    return () => window.clearTimeout(timer)
  }, [feedback])
  const change = (next: string | undefined, isGenerated = false): void => {
    attempt.current++
    setFeedback('idle')
    edit(next, isGenerated)
  }
  const generate = (): void => {
    try {
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32))
      change(Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(''), true)
    } catch {
      setFeedback('unavailable')
    }
  }
  const copy = async (): Promise<void> => {
    if (!editable || !value?.trim() || kind === 'bearer') return
    const id = ++attempt.current
    try {
      await navigator.clipboard.writeText(value.trim())
      if (id === attempt.current) setFeedback('copied')
    } catch {
      if (id === attempt.current) setFeedback('manual')
    }
  }
  const generateLabel = instance
      ? t('settings.credential.generateInstance')
      : t('settings.credential.generateApiKey'),
    copyLabel = instance
      ? t('settings.credential.copyInstance')
      : t('settings.credential.copyApiKey'),
    revealLabel = instance
      ? t('settings.credential.revealInstance')
      : t('settings.credential.revealApiKey')
  const clearLabel = instance
    ? t('settings.credential.clearInstance')
    : t('settings.credential.clearCredential')
  const clearTitle = instance
    ? t('settings.credential.clearInstanceTitle')
    : t('settings.credential.clearCredentialTitle')
  const setupHint = instance
    ? t('settings.credential.setupHintInstance')
    : t('settings.credential.setupHintApiKey')
  const note =
    feedback === 'unavailable'
      ? t('settings.credential.note.unavailable')
      : feedback === 'copied'
        ? generated
          ? t('settings.credential.note.copiedWithSetup', { setupHint })
          : t('settings.credential.note.copied')
        : revealed
          ? t('settings.credential.note.revealed')
          : feedback === 'manual'
            ? generated
              ? t('settings.credential.note.manualGenerated')
              : t('settings.credential.note.manual')
            : generated && value
              ? t('settings.credential.note.generated', { setupHint })
              : value === ''
                ? t('settings.credential.note.removed')
                : readError
                  ? t('settings.credential.note.readError')
                  : ''
  return (
    <div className="engine-credential">
      <div className="engine-credential__entry">
        <input
          ref={input}
          className="field__input sg__input sg__input--wide"
          type={revealed ? 'text' : 'password'}
          autoComplete="new-password"
          autoCapitalize="none"
          spellCheck={false}
          aria-label={instance ? t('settings.credential.ariaInstance') : t('settings.credential.ariaRemote')}
          aria-describedby={note ? hintId : undefined}
          maxLength={instance ? 4096 : 16384}
          placeholder={placeholder}
          value={personalAccount ? '' : (value ?? '')}
          disabled={!editable}
          onBlur={() => {
            if (revealed) setFeedback('manual')
          }}
          onChange={(event) => {
            const next = event.target.value
            change(next.trim() ? next : undefined)
          }}
        />
        {kind !== 'bearer' && !personalAccount && (
          <IconButton
            icon="sparkles"
            label={generateLabel}
            title={generateLabel}
            disabled={!editable}
            onClick={generate}
          />
        )}
        {kind !== 'bearer' && !personalAccount && !!value?.trim() && (
          <IconButton
            icon={feedback === 'copied' ? 'check' : 'copy'}
            label={copyLabel}
            title={copyLabel}
            disabled={!editable}
            onClick={() => void copy()}
          />
        )}
        {feedback === 'manual' && generated && value && !personalAccount && (
          <IconButton
            icon="eye-outline"
            label={revealLabel}
            title={revealLabel}
            disabled={!editable}
            onClick={() => setFeedback('revealed')}
          />
        )}
        {canRemove && (
          <IconButton
            icon="trash"
            label={clearLabel}
            title={clearTitle}
            disabled={disabled || value === ''}
            onClick={() => change('')}
          />
        )}
      </div>
      <span className="engine-credential__hint" id={hintId} role="status">
        {note}
      </span>
    </div>
  )
}
