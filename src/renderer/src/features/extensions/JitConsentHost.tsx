import { useEffect, useRef, useSyncExternalStore, type JSX } from 'react'
import { Icon } from '@renderer/ui/icons'
import { useT } from '@renderer/core/i18n'
import { useMotionPresence, useMotionValue } from '@renderer/ui/MotionPresence'
import { OverlayScope, useOverlay } from '@renderer/ui/overlay'
import { getActiveJitConsent, resolveActiveJitConsent, subscribeJitConsent } from './jit-consent'

/**
 * Trusted host modal for plugin Just-In-Time (JIT) capability authorization.
 * Mounted at the application root outside all plugin sandboxes so plugins can
 * never forge, obscure, or clickjack consent prompts.
 */
export function JitConsentHost(): JSX.Element | null {
  const t = useT()
  const activeRequest = useSyncExternalStore(subscribeJitConsent, getActiveJitConsent)
  const request = useMotionValue(activeRequest)
  const motion = useMotionPresence(Boolean(activeRequest))
  const panelRef = useRef<HTMLDivElement>(null)
  const primaryRef = useRef<HTMLButtonElement>(null)
  const overlay = useOverlay({
    open: Boolean(activeRequest),
    present: motion.present,
    modal: true,
    panelRef,
    closeOnOutside: false,
    closeOnEscape: true,
    onClose: () => {
      if (activeRequest) resolveActiveJitConsent(activeRequest.id, 'deny')
    }
  })

  useEffect(() => {
    if (!activeRequest) return
    primaryRef.current?.focus({ preventScroll: true })
  }, [activeRequest])

  if (!motion.present || !request) return null

  const canSessionGrant = Boolean(request.sessionId)
  const highRisk = request.riskBucket === 'ai-background' || request.riskBucket === 'data-write'

  return (
    <OverlayScope id={overlay.id}>
    <div
      className="jit-consent__backdrop"
      role="presentation"
      {...motion.motionProps}
      {...overlay.layerProps}
      data-motion-axis="y"
    >
      <div
        ref={panelRef}
        className="jit-consent__dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="jit-consent-title"
        aria-describedby="jit-consent-desc"
        tabIndex={-1}
      >
        <header className="jit-consent__header">
          <span className={`jit-consent__badge jit-consent__badge--${highRisk ? 'warn' : 'info'}`}>
            <Icon name="shield" size={18} />
          </span>
          <div>
            <h2 id="jit-consent-title">{t('extensions.jit.title', { name: request.pluginName })}</h2>
            <p className="jit-consent__subtitle">{t('extensions.jit.subtitle')}</p>
          </div>
        </header>

        <div id="jit-consent-desc" className="jit-consent__body">
          <div className="jit-consent__capability">
            <strong>{request.capabilityTitle}</strong>
            <code>{request.capability}</code>
          </div>
          <p>{request.capabilitySummary}</p>
          {highRisk ? (
            <p className="jit-consent__warning">
              {t('extensions.jit.highRiskWarning')}
            </p>
          ) : null}
          {request.reexecutesTool ? (
            <p className="jit-consent__note">{t('extensions.jit.reexecuteNote')}</p>
          ) : null}
        </div>

        <footer className="jit-consent__actions">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => resolveActiveJitConsent(request.id, 'deny')}
          >
            {t('extensions.jit.deny')}
          </button>
          <div className="jit-consent__allow-group">
            <button
              type="button"
              className="btn"
              onClick={() => resolveActiveJitConsent(request.id, 'always')}
            >
              {request.reexecutesTool ? t('extensions.jit.alwaysAllowAndRerun') : t('extensions.jit.alwaysAllow')}
            </button>
            {canSessionGrant ? (
              <button
                ref={primaryRef}
                type="button"
                className="btn btn--primary"
                onClick={() => resolveActiveJitConsent(request.id, 'session')}
              >
                {request.reexecutesTool ? t('extensions.jit.sessionAllowAndRerun') : t('extensions.jit.sessionAllowOnly')}
              </button>
            ) : (
              <button
                ref={primaryRef}
                type="button"
                className="btn btn--primary"
                onClick={() => resolveActiveJitConsent(request.id, 'always')}
              >
                {t('extensions.jit.allowAndContinue')}
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
    </OverlayScope>
  )
}
