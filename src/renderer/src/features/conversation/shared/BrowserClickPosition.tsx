import type { CSSProperties, JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import type { ToolBrowserSnapshot } from './browser-snapshot'
import { BrowserPositionPreview } from './BrowserPositionPreview'

type Click = NonNullable<ToolBrowserSnapshot['interaction']>
const coordinate = (value: number): string => String(Math.round(value * 10) / 10)
const label = (value: string): string => value.length > 200 ? `${value.slice(0, 200)}…` : value

/** Coordinates belong to the viewport captured before dispatch, even if the click navigated away. */
export function BrowserClickPosition({ click }: { click: Click }): JSX.Element {
  const t = useT()
  const { width, height } = click.viewport
  const unit = Math.max(width, height) / 100
  const bounds = click.target?.bounds
  // Match ordinary screenshots without stretching the SVG across the row;
  // its viewport remains unchanged so the click overlays keep their coordinates.
  const previewStyle = {
    '--browser-preview-width': `${click.screenshot?.width ?? width}px`,
    '--browser-preview-ratio': width / height
  } as CSSProperties
  return (
    <div className="tool-browser-click" style={previewStyle}>
      <div className="tool-browser-click__heading">
        <strong>{t('conversation.s1.browserClick.heading')}</strong>
        <span className="tool-browser-click__coords">X {coordinate(click.x)} · Y {coordinate(click.y)}</span>
      </div>
      {click.target?.name ? (
        <div className="tool-browser-click__target"><span>{label(click.target.name)}</span></div>
      ) : null}
      <BrowserPositionPreview screenshot={click.screenshot} viewport={click.viewport} title={t('conversation.s1.browserClick.beforeScreenshotTitle')} className="tool-browser-click__map"
        description={t('conversation.s1.browserClick.diagramDescription', { x: coordinate(click.x), y: coordinate(click.y) })}>
        <path className="tool-browser-click__guides" d={`M 0 ${click.y} H ${width} M ${click.x} 0 V ${height}`} />
        {bounds ? <rect className="tool-browser-click__bounds" x={bounds.x} y={bounds.y} width={bounds.width} height={bounds.height} /> : null}
        <circle className="tool-browser-click__halo" cx={click.x} cy={click.y} r={unit * 3} />
        <circle className="tool-browser-click__point" cx={click.x} cy={click.y} r={unit * 1.2} />
      </BrowserPositionPreview>
      <div className="tool-browser-click__caption">{click.screenshot ? t('conversation.s1.browserClick.captionBeforeImage') : t('conversation.s1.browserClick.captionViewport')}</div>
    </div>
  )
}
