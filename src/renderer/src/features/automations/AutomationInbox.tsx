import { ErrorText } from '@renderer/ui/ErrorText'
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import type { CronAutomationRun, CronNotification } from '@shared/automation'
import { getEngineSource } from '@renderer/core/engine/source'
import { formatDateTime, t as translate, useT } from '@renderer/core/i18n'
import { Icon } from '@renderer/ui/icons'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { getAutomationNotifications, getAutomationRun, markAllAutomationNotificationsRead, markAutomationNotificationRead } from './automation-client'
import { getRunLabel } from './automation-draft'

export function AutomationInbox({ onUnreadCount, onOpenRun }: { onUnreadCount: (count: number) => void; onOpenRun: (run: CronAutomationRun) => void | Promise<void> }): JSX.Element {
  const t = useT()
  const [items, setItems] = useState<CronNotification[]>([]), [nextCursor, setNextCursor] = useState<string | null>(null)
  const [unreadCount, setUnreadCount] = useState(0)
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [busy, setBusy] = useState<string | null>(null), [markingAll, setMarkingAll] = useState(false)
  const owned = useRef(true), requestId = useRef(0), pending = useRef(false)
  const onUnreadCountRef = useRef(onUnreadCount)
  onUnreadCountRef.current = onUnreadCount
  const load = useCallback(async (cursor?: string): Promise<void> => {
    if (pending.current) return
    pending.current = true
    const id = ++requestId.current, source = getEngineSource()
    setLoading(true)
    try {
      const page = await getAutomationNotifications(cursor)
      if (!owned.current || id !== requestId.current || source !== getEngineSource()) return
      setItems(previous => cursor ? [...new Map([...previous, ...page.items].map(item => [item.id, item])).values()] : page.items)
      setNextCursor(page.nextCursor); setUnreadCount(page.unreadCount); onUnreadCountRef.current(page.unreadCount); setError('')
    } catch (cause) { if (owned.current && id === requestId.current && source === getEngineSource()) setError(cause instanceof Error ? cause.message : translate('automations.inbox.loadError')) }
    finally { pending.current = false; if (owned.current && id === requestId.current) setLoading(false) }
  }, [])
  useEffect(() => { owned.current = true; void load(); return () => { owned.current = false; requestId.current += 1 } }, [load])
  const open = async (item: CronNotification): Promise<void> => {
    if (busy || markingAll) return
    setBusy(item.id)
    const source = getEngineSource()
    try {
      const run = await getAutomationRun(item.runId)
      if (!owned.current || source !== getEngineSource()) return
      const updated = await markAutomationNotificationRead(item.id)
      if (!owned.current || source !== getEngineSource()) return
      setItems(previous => previous.map(value => value.id === updated.id ? updated : value))
      if (!item.readAt && updated.readAt) setUnreadCount(previous => Math.max(0, previous - 1))
      await onOpenRun(run)
      if (owned.current && source === getEngineSource()) void load()
    } catch (cause) { if (owned.current && source === getEngineSource()) setError(cause instanceof Error ? cause.message : t('automations.inbox.openError')) }
    finally { if (owned.current && source === getEngineSource()) setBusy(null) }
  }
  const markAllRead = async (): Promise<void> => {
    if (markingAll || busy || loading || pending.current || unreadCount === 0) return
    pending.current = true
    const id = ++requestId.current, source = getEngineSource()
    let shouldReload = false
    setMarkingAll(true); setError('')
    try {
      const result = await markAllAutomationNotificationsRead()
      if (!owned.current || id !== requestId.current || source !== getEngineSource()) return
      setUnreadCount(result.unreadCount)
      onUnreadCountRef.current(result.unreadCount)
      if (result.unreadCount === 0) {
        setItems(previous => previous.map(item => item.readAt ? item : { ...item, readAt: result.readAt }))
      } else {
        shouldReload = true
      }
    } catch (cause) { if (owned.current && id === requestId.current && source === getEngineSource()) setError(cause instanceof Error ? cause.message : t('automations.error.markAllReadFailed')) }
    finally {
      pending.current = false
      if (owned.current && id === requestId.current) setMarkingAll(false)
      if (shouldReload && owned.current && id === requestId.current && source === getEngineSource()) void load()
    }
  }
  return <section className="automation-inbox" aria-label={t('automations.inbox.ariaLabel')}>
    <header className="automation-section-heading"><div><h3>{t('automations.inbox.title')}</h3><p>{t('automations.inbox.description')}</p></div><div className="automation-inbox__actions"><button type="button" className="btn btn--sm" disabled={loading || markingAll || Boolean(busy) || unreadCount === 0} onClick={() => void markAllRead()}>{markingAll ? <Spinner size={13} /> : <Icon name="check-all" size={14} />}{t('automations.inbox.markAllRead')}</button><button type="button" className="btn btn--sm" disabled={loading || markingAll} onClick={() => void load()}>{t('automations.inbox.refresh')}</button></div></header>
    {error ? <div className="automation-error" role="alert"><span><ErrorText message={error} /></span><DismissButton onDismiss={() => setError('')} /></div> : null}
    {!items.length ? <div className="automation-empty">{loading ? <Spinner size={20} /> : <Icon name="clock-outline" size={24} />}<h3>{loading ? t('automations.inbox.loading') : t('automations.inbox.empty')}</h3></div> : <div className="automation-inbox__list">{items.map(item => <button type="button" key={item.id} className="automation-notification" data-read={Boolean(item.readAt)} disabled={Boolean(busy) || markingAll} onClick={() => void open(item)}>
      <span className="automation-notification__indicator" aria-hidden="true">{busy === item.id ? <Spinner size={14} /> : <Icon name={item.payload.status === 'waiting' ? 'chat' : 'clock-outline'} size={16} />}</span>
      <span><strong>{item.payload.jobName}</strong><small>{!item.readAt ? t('automations.inbox.unread', { status: getRunLabel(item.payload.status) }) : getRunLabel(item.payload.status)}</small></span>
      <time>{formatDateTime(item.createdAt)}</time><Icon name="chevron-right" size={14} />
    </button>)}</div>}
    {nextCursor ? <button type="button" className="btn automation-load-more" disabled={loading} onClick={() => void load(nextCursor)}>{t('automations.inbox.loadMore')}</button> : null}
  </section>
}
