import { createContext, useContext, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { ToolIcon } from './tool-icon'
import { toolDisplayName } from './tool-names'

export const OpenTurnDeliverables = createContext<(() => void) | null>(null)

function deliveryCount(result: string): number | null {
  // Count the accepted files, not the requested ones. Older receipts may lack a list.
  let receipt: unknown
  try { receipt = JSON.parse(result) } catch { return null }
  if (!receipt || typeof receipt !== 'object' || !('status' in receipt) || receipt.status !== 'staged' ||
    !('items' in receipt) || !Array.isArray(receipt.items) || receipt.items.length > 16 ||
    receipt.items.some(item => !item || typeof item !== 'object' || item.error)) return null
  return receipt.items.length
}

export function DeliveryReceipt({ id, result }: { id: string; result: string }): JSX.Element {
  const t = useT()
  const open = useContext(OpenTurnDeliverables)
  const count = deliveryCount(result)
  const deliverablesLabel = t('conversation.s1.delivery.deliverablesTab')
  return <div className="compact-tool-row--quiet delivery-receipt" data-tool-id={id} data-tool-state="done">
    <span className="logline__icon" aria-hidden="true"><ToolIcon name="deliver_files" size={13} /></span>
    <span className="logline__name">{toolDisplayName('deliver_files')}</span>
    <span>{count === null ? t('conversation.s1.delivery.unconfirmed') : count === 0 ? t('conversation.s1.delivery.cleared') : <>
      {t('conversation.s1.delivery.stagedPrefix', { count })}{open ? <button type="button" className="delivery-receipt__link" onClick={open}>{deliverablesLabel}</button> : deliverablesLabel}{t('conversation.s1.delivery.stagedSuffix')}
    </>}</span>
  </div>
}
