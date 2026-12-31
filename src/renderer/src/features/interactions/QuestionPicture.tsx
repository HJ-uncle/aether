import { useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import type { PendingOption } from '@renderer/core/engine/pending'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { useT } from '@renderer/core/i18n'
import { useAttachmentImageThumbnail } from '../conversation/shared/AttachmentChip'
import { observeAttachmentThumbnailPriority } from '../conversation/shared/attachment-thumbnail-store'
import { classifyChatImage, type ChatImageSource } from '../conversation/shared/chat-image-source'
import type { ChatFileContext } from '../conversation/shared/chat-link'
import type { ThumbnailPriority } from '../artifacts/thumbnail-priority-queue'

type Picture = { alt: string; target: Exclude<ChatImageSource, { kind: 'unavailable' }> }
export type QuestionOption = PendingOption & { picture?: Picture }

/** Only a leading Markdown image is a preview. Never reinterpret the answer label or value. */
export function questionOption(option: PendingOption, sessionId?: string): QuestionOption {
  const match = option.description?.trim().match(/^!\[([^\]\r\n]*)\]\((?:<([^<>\r\n]+)>|([^()\r\n]+))\)([\s\S]*)$/)
  if (!match) return option
  const [, alt, quoted, plain, text] = match
  const href = (quoted || plain).trim()
  const target = classifyChatImage(href, sessionId)
  if (target.kind === 'unavailable') {
    return /^data:/i.test(href) ? { ...option, description: [alt, target.message, text.trim()].filter(Boolean).join(' ') } : option
  }
  // Limit requests to the session thumbnail API. No absolute paths, file URLs,
  // cross-session references, legacy project copies or full-size reads.
  if (target.kind === 'file' && (!sessionId || /^(?:[\\/]|[a-z]:)/i.test(target.path) ||
    !/\.(?:png|jpe?g|webp|gif|bmp)$/i.test(target.path))) return option
  return { ...option, description: text.trim(), picture: { alt: alt.trim(), target } }
}

function Preview({ src, alt }: { src: string; alt: string }): JSX.Element {
  const t = useT()
  const [failed, setFailed] = useState('')
  return failed === src ? <span>{alt || t('conversation.s1.chatImage.decodeFailed')}</span>
    : <img src={src} alt={alt} loading="lazy" decoding="async" draggable={false} onError={() => setFailed(src)} />
}

/** ChatImage opens a lightbox; here the entire label, including the picture, must select the option. */
function SessionPreview({ path, context, alt }: { path: string; context: ChatFileContext; alt: string }): JSX.Element {
  const t = useT()
  const host = useRef<HTMLSpanElement>(null)
  const [owner] = useState(getEngineSource)
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [priority, setPriority] = useState<ThumbnailPriority | null>(null)
  useEffect(() => {
    if (!host.current) return
    return observeAttachmentThumbnailPriority(host.current, '160px', setPriority)
  }, [])
  const preview = useAttachmentImageThumbnail(context.workspaceRoot ?? null, { path, name: path, type: 'image/png', size: 0 },
    context.sessionId, owner === source ? priority : null, { allowLegacyProjectCopy: false })
  return <span ref={host} className="work-question__picture">
    {owner !== source ? t('conversation.s1.chatImage.connectionChanged')
      : preview.src ? <Preview src={preview.src} alt={alt} />
        : preview.error ? (alt || t('conversation.s1.chatImage.loadUnavailable')) : t('conversation.s1.chatImage.loading')}
  </span>
}

export function QuestionPicture({ picture, context }: { picture: Picture; context?: ChatFileContext }): JSX.Element | null {
  const { target, alt } = picture
  if (target.kind === 'data') return <span className="work-question__picture"><Preview src={target.src} alt={alt} /></span>
  return context?.sessionId ? <SessionPreview path={target.path} context={context} alt={alt} /> : null
}
