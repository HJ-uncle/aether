import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { PreviewImage } from '@renderer/ui/ImagePlaceholder'
import { useT } from '@renderer/core/i18n'
import { inlinePngSize } from './tool-image'

type Size = { width: number; height: number }

/** Tool receipts already contain their pixels. Keep them lazy; never use the
 * document path, title or page number as an identity for another read. */
export function ToolImagePreview({ src, alt, label, unavailable, onOpen }: {
  src: string; alt: string; label: string; unavailable: string; onOpen: (size?: Size) => void
}): JSX.Element {
  const t = useT()
  const figure = useRef<HTMLElement>(null)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')
  const [failed, setFailed] = useState<string>()
  const [loaded, setLoaded] = useState<{ src: string; size: Size }>()
  const header = useMemo(() => inlinePngSize(src), [src])
  const size = loaded?.src === src ? loaded.size : header
  useEffect(() => {
    if (visible || !figure.current) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        setVisible(true)
        observer.disconnect()
      }
    }, { rootMargin: '320px 0px' })
    observer.observe(figure.current)
    return () => observer.disconnect()
  }, [visible])
  const box = size ? { width: Math.min(size.width, 360 * size.width / size.height), aspectRatio: `${size.width} / ${size.height}` } : undefined
  return <figure ref={figure} className="tool-result__image">
    {failed === src ? <div className="tool-result__image-error" role="status" style={box}>
      {unavailable} <button type="button" onClick={() => setFailed(undefined)}>{t('conversation.s1.chatImage.reload')}</button>
    </div> : <button type="button" className="tool-result__preview" aria-label={label} style={box} onClick={() => onOpen(size)}>
      <PreviewImage src={visible ? src : undefined} size={size} alt={alt} loading="lazy" onError={() => setFailed(src)}
        onLoad={({ currentTarget: image }) => {
          const { naturalWidth: width, naturalHeight: height } = image
          if (width && height && (width !== size?.width || height !== size?.height)) setLoaded({ src, size: { width, height } })
        }} />
    </button>}
  </figure>
}
