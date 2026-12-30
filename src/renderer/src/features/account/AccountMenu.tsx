import { useEffect, useId, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { useT } from '@renderer/core/i18n'
import { openAppSettings } from '../settings/app-settings-navigation'
import { ACCOUNT_STATUS_LABELS, useAccount } from './account-store'
import { AccountAvatar } from './AccountAvatar'
import './account.css'

export function AccountMenu(): JSX.Element | null {
  const t = useT()
  const { account, loading } = useAccount()
  const button = useRef<HTMLButtonElement>(null)
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  const tooltipId = useId()
  const user = account.user
  const show = (): void => { setAnchor(button.current?.getBoundingClientRect() ?? null) }
  useEffect(() => {
    if (!user) { setAnchor(null); return }
    if (!anchor) return
    const close = (): void => setAnchor(null)
    const onOutsidePointerDown = (event: PointerEvent): void => {
      if (button.current && event.target instanceof Node && button.current.contains(event.target)) return
      close()
    }
    document.addEventListener('pointerdown', onOutsidePointerDown, true)
    window.addEventListener('blur', close)
    return () => {
      document.removeEventListener('pointerdown', onOutsidePointerDown, true)
      window.removeEventListener('blur', close)
    }
  }, [anchor, user])
  if (!user) return null
  return <>
    <button ref={button} type="button" className="menu-bar__action account-menu__trigger"
      aria-label={t('account.menu.personalAccount')} aria-describedby={anchor ? tooltipId : undefined}
      onMouseEnter={show} onMouseLeave={() => setAnchor(null)} onFocus={show} onBlur={() => setAnchor(null)}
      onKeyDown={(event) => { if (event.key === 'Escape') setAnchor(null) }}
      onClick={() => { setAnchor(null); openAppSettings('account') }}>
      <AccountAvatar name={user.name} avatarUrl={user.avatarUrl} />
      {account.status !== 'authenticated' ? <span className="account-menu__status-dot" /> : null}
    </button>
    {anchor ? createPortal(<div id={tooltipId} role="tooltip" className="account-hover material"
      style={{ top: anchor.bottom + 8, right: Math.max(12, window.innerWidth - anchor.right) }}>
      <div className="account-hover__identity"><AccountAvatar name={user.name} avatarUrl={user.avatarUrl} large />
        <div><strong>{user.name || t('account.menu.personalAccount')}</strong><span>{loading ? t('account.menu.loading') : ACCOUNT_STATUS_LABELS[account.status]}</span></div>
      </div>
      {user.email ? <p>{user.email}</p> : null}
      {user.bio ? <p className="account-hover__bio">{user.bio}</p> : null}
      <span className="account-hover__hint">{t('account.menu.profileHint')}</span>
    </div>, document.body) : null}
  </>
}
