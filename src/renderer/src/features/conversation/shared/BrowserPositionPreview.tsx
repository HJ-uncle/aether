import { useState, type JSX, type ReactNode } from 'react'
import { useT } from '@renderer/core/i18n'
import { Dialog } from '@renderer/ui/Dialog'
import type { ToolBrowserSnapshot } from './browser-snapshot'

/** The saved image and overlays share CSS viewport coordinates, including in the zoom dialog. */
export function BrowserPositionPreview({ screenshot, viewport, title, description, className, children }: {
  screenshot?: ToolBrowserSnapshot['screenshot']
  viewport: { width: number; height: number }
  title: string
  description: string
  className: string
  children?: ReactNode
}): JSX.Element {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  const [failedSource, setFailedSource] = useState('')
  const source = screenshot?.dataUrl
  const hasImage = !!source && failedSource !== source
  const { width, height } = viewport
  const map = (large = false): JSX.Element => (
    <svg className={`${className} tool-browser-position__map${hasImage ? ' tool-browser-position__map--image' : ''}${large ? ' tool-browser-position__map--expanded' : ''}`}
      viewBox={`0 0 ${width} ${height}`} role="img" aria-label={description}>
      <rect className="tool-browser-click__viewport" x={0} y={0} width={width} height={height} />
      {hasImage ? <image className="tool-browser-position__image" href={source} x={0} y={0} width={width} height={height}
        preserveAspectRatio="none" onError={() => { setFailedSource(source); setExpanded(false) }} /> : null}
      {children}
    </svg>
  )
  return (
    <>
      {hasImage ? (
        <button type="button" className="tool-browser-position__preview" aria-label={t('conversation.s1.browserPreview.zoomTitle', { title })}
          title={children ? t('conversation.s1.browserPreview.zoomWithPosition') : t('conversation.s1.browserPreview.zoomScreenshot')} onClick={() => setExpanded(true)}>{map()}</button>
      ) : children ? map() : null}
      {!hasImage ? <div className="tool-browser-position__hint">
        {source
          ? (children ? t('conversation.s1.browserPreview.screenshotUnavailableWithDiagram') : t('conversation.s1.browserPreview.screenshotUnavailable'))
          : (children ? t('conversation.s1.browserPreview.screenshotNotSavedWithDiagram') : t('conversation.s1.browserPreview.screenshotNotSaved'))}
      </div> : null}
      <Dialog title={title} className="modal--browser-position" width={1040} open={expanded && hasImage} onClose={() => setExpanded(false)}>
        {map(true)}
        <div className="tool-browser-position__hint">{description}</div>
      </Dialog>
    </>
  )
}
