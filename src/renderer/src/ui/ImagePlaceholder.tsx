import { useEffect, useLayoutEffect, useRef, useState, type ImgHTMLAttributes, type JSX } from 'react'
import { imageMiniatures, type ImageMiniature } from '@renderer/core/workbench/image-miniature'
import { MOTION_REDUCED_QUERY } from './motion'
import './image-placeholder.css'

const dawn = <svg className="image-placeholder__landscape" viewBox="0 0 360 200" fill="currentColor">
  <g className="image-placeholder__sun">
    <circle cx="182" cy="71" r="34" opacity=".18" />
    <circle cx="182" cy="71" r="23" opacity=".45" />
    <circle cx="182" cy="71" r="13" fill="currentColor" />
  </g>
  <path opacity=".34" d="M104 132 145 85q5-6 11 0l44 47Z" />
  <path opacity=".76" d="m142 132 58-58q7-7 13 0l46 58Z" />
  <path opacity=".38" d="m113 132 33-30 30 30Z" />
  <path d="M93 132h174" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
</svg>

const orbit = <svg className="image-placeholder__sky" viewBox="0 0 280 132" fill="currentColor">
  <path opacity=".58" d="M31 38h2v2h-2zm29 72h2v2h-2zm179-20h2v2h-2zM87 20h2v2h-2zm103 96h2v2h-2zm57-93h2v2h-2z" />
  <g transform="translate(140 66) rotate(-20)">
    <ellipse rx="104" ry="43" fill="none" stroke="currentColor" opacity=".20" />
    <ellipse rx="84" ry="28" fill="none" stroke="currentColor" opacity=".53" />
    <g transform="scale(1 .33333)">
      <g className="image-placeholder__orbit">
        <g transform="translate(84)">
          <g className="image-placeholder__orbit image-placeholder__satellite">
            <ellipse rx="10" ry="30" opacity=".28" />
            <ellipse rx="4" ry="12" />
          </g>
        </g>
      </g>
    </g>
  </g>
  <g className="image-placeholder__star">
    <path d="M140 31Q144 62 172 66Q144 70 140 101Q136 70 108 66Q136 62 140 31" />
    <path fill="currentColor" d="M168 24Q169 36 180 37Q169 38 168 50Q167 38 156 37Q167 36 168 24" />
  </g>
</svg>

function Mist({ pixels }: { pixels: ImageData }): JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => { canvas.current?.getContext('2d')?.putImageData(pixels, 0, 0) }, [pixels])
  return <>
    <canvas ref={canvas} width={pixels.width} height={pixels.height} />
    <svg className="image-placeholder__focus" viewBox="0 0 60 60" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <path d="M3 18V9q0-6 6-6h9m24 0h9q6 0 6 6v9m0 24v9q0 6-6 6h-9m-24 0H9q-6 0-6-6v-9" />
      <circle cx="30" cy="30" r="2" fill="currentColor" stroke="none" />
    </svg>
  </>
}

export function ImagePlaceholder({ generating, publishing, sized, miniature, revealing }: {
  generating?: boolean
  publishing?: boolean
  sized?: boolean
  miniature?: ImageMiniature
  revealing?: boolean
}): JSX.Element {
  const ref = useRef<HTMLSpanElement>(null)
  // A run can settle before its just-published frame has decoded. Keep this
  // handoff quiet for the lifetime of the loading layer, not of the gallery.
  const [published] = useState(publishing)
  const kind = generating ? 'orbit' : published || publishing ? 'static' : miniature ? 'mist' : sized ? 'dawn' : 'static'
  useEffect(() => {
    const node = ref.current
    if (!node || kind === 'static' || revealing || typeof IntersectionObserver === 'undefined') return
    // A near-viewport fetch is not a reason to animate a clipped or hidden row.
    const observer = new IntersectionObserver(entries => node.toggleAttribute('data-in-view', entries.at(-1)?.isIntersecting))
    observer.observe(node)
    return () => observer.disconnect()
  }, [kind, revealing])
  return <span ref={ref} className="image-placeholder" data-placeholder={kind} data-revealing={revealing || undefined} aria-hidden="true">
    {kind === 'orbit' ? orbit : kind === 'mist' && miniature ? <Mist pixels={miniature.pixels} /> : kind === 'dawn' ? dawn : null}
  </span>
}

/** The owner supplies the geometry and access-checked source. The real img stays
 * in place during the reveal; changing quality never remounts it or covers it. */
export function PreviewImage({ src, instant, cacheKey, size, quiet, publishing, ...props }: Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  src?: string | null
  instant?: boolean
  cacheKey?: string
  size?: { width: number; height: number }
  quiet?: boolean
  publishing?: boolean
}): JSX.Element {
  const ref = useRef<HTMLImageElement>(null)
  const [shown, setShown] = useState<{ url: string; fading: boolean }>()
  const width = size?.width, height = size?.height
  useLayoutEffect(() => {
    const image = ref.current
    if (!src || !image) return
    const cached = instant || (image.complete && image.naturalWidth > 0)
    if (cached && !instant) setShown({ url: src, fading: false })
    if (cached && (!cacheKey || imageMiniatures.peek(cacheKey))) return
    let live = true, cancelCapture: (() => void) | undefined
    let timer: number | undefined
    const loaded = async (): Promise<void> => {
      try { await image.decode() } catch {
        // Native onError owns failures. Some valid animated images reject decode().
        if (!image.complete || !image.naturalWidth) return
      }
      if (!live) return
      if (!cached) {
        const fading = !window.matchMedia(MOTION_REDUCED_QUERY).matches
        setShown({ url: src, fading })
        if (fading) timer = window.setTimeout(() => setShown({ url: src, fading: false }), 180)
      }
      if (cacheKey) cancelCapture = imageMiniatures.capture(cacheKey, image, width, height)
    }
    if (image.complete) void loaded()
    else image.addEventListener('load', loaded, { once: true })
    return () => {
      live = false
      image.removeEventListener('load', loaded)
      window.clearTimeout(timer)
      cancelCapture?.()
    }
  }, [src, instant, cacheKey, width, height])
  const decoded = src && shown?.url === src ? shown : undefined
  return <>
    {src && <img {...props} ref={ref} src={src} decoding={instant ? 'sync' : props.decoding ?? 'async'} />}
    {!instant && (!decoded || decoded.fading) && <ImagePlaceholder publishing={publishing} sized={!quiet && !!size}
      miniature={!quiet && cacheKey ? imageMiniatures.peek(cacheKey) : undefined} revealing={decoded?.fading} />}
  </>
}
