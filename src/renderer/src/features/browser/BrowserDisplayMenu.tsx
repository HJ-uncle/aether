import { useEffect, useRef, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import type { BrowserTabState, BrowserViewport } from '@shared/browser'
import { Icon } from '@renderer/ui/icons'
import { Popover } from '@renderer/ui/Popover'
import { Select } from '@renderer/ui/Select'
import { customViewportLabel, DESKTOP_VIEWPORT, PHONE_VIEWPORT, viewportPreset } from './viewport-display'
import './browser-surface.css'

type Inspector = 'console' | 'network' | null

/** Work gives the page the full height until a display or inspection control is needed. */
export function BrowserDisplayMenu({ tab, inspector, onViewport, onZoom, onInspector }: {
  tab: BrowserTabState
  inspector: Inspector
  onViewport: (value: BrowserViewport | null) => void
  onZoom: (value: number) => void
  onInspector: (value: Inspector) => void
}): JSX.Element {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [custom, setCustom] = useState(false)
  const [width, setWidth] = useState('1280')
  const [height, setHeight] = useState('800')
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const mode = viewportPreset(tab.viewport)
  const modified = Boolean(tab.viewport || tab.zoomFactor !== 1 || inspector)
  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => panel.current?.querySelector<HTMLButtonElement>('button')?.focus())
    return () => cancelAnimationFrame(frame)
  }, [open])
  const close = (): void => { setOpen(false); trigger.current?.focus({ preventScroll: true }) }
  return <Popover className="work-browser-display" panelClassName="work-browser-display__popover" label={t('browser.display.label')}
    width={284} placement="down" align="end" open={open} onOpenChange={setOpen}
    trigger={() => <button ref={trigger} type="button" className={`browser-tool${open ? ' is-active' : ''}`}
      title={t('browser.display.triggerTitle', { viewport: tab.viewport ? `${tab.viewport.width} × ${tab.viewport.height}` : t('browser.viewport.fit'), zoom: Math.round(tab.zoomFactor * 100) })}
      aria-label={t('browser.display.label')} aria-haspopup="dialog" aria-expanded={open} data-display-modified={modified || undefined}>
      <Icon name="sliders" size={16} />
    </button>}>
    <div ref={panel} className="work-browser-display__content" onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
    }}>
      <div className="work-browser-display__heading"><strong>{t('browser.display.heading')}</strong><button type="button" className="browser-tool" aria-label={t('browser.display.close')} onClick={close}><Icon name="close" size={14} /></button></div>
      <div className="work-browser-display__row"><span>{t('browser.display.viewport')}</span><Select value={custom ? 'custom' : mode} ariaLabel={t('browser.display.viewportAria')} width={220}
        options={[{ value: 'fit', label: t('browser.viewport.fit') }, { value: 'desktop', label: t('browser.viewport.desktop') }, { value: 'phone', label: t('browser.viewport.phone') },
          { value: 'custom', label: mode === 'custom' ? customViewportLabel(tab.viewport) : t('browser.viewport.customPlaceholder') }]}
        onChange={value => {
          setCustom(value === 'custom')
          if (value === 'custom') { setWidth(String(tab.viewport?.width ?? 1280)); setHeight(String(tab.viewport?.height ?? 800)) }
          else onViewport(value === 'phone' ? PHONE_VIEWPORT : value === 'desktop' ? DESKTOP_VIEWPORT : null)
        }} /></div>
      {custom ? <form className="work-browser-display__dimensions" onSubmit={event => {
        event.preventDefault(); event.stopPropagation()
        onViewport({ width: Number(width), height: Number(height), mobile: false, deviceScaleFactor: 1 }); setCustom(false)
      }}>
        <label>{t('browser.display.width')}<input className="ui-input ui-input--compact" aria-label={t('browser.display.widthAria')} type="number" min={240} max={3840} required value={width} onChange={event => setWidth(event.target.value)} /></label>
        <span aria-hidden="true">×</span>
        <label>{t('browser.display.height')}<input className="ui-input ui-input--compact" aria-label={t('browser.display.heightAria')} type="number" min={240} max={3840} required value={height} onChange={event => setHeight(event.target.value)} /></label>
        <button type="submit">{t('browser.common.apply')}</button>
        <button type="button" className="browser-tool" aria-label={t('browser.display.cancelCustomViewport')} onClick={() => setCustom(false)}><Icon name="close" size={14} /></button>
      </form> : null}
      <div className="work-browser-display__row"><span>{t('browser.display.zoom')}</span><Select value={String(tab.zoomFactor)} ariaLabel={t('browser.display.zoomAria')} width={140}
        options={[...new Set([0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 2, tab.zoomFactor])].sort((a, b) => a - b)
          .map(factor => ({ value: String(factor), label: `${Math.round(factor * 100)}%` }))}
        onChange={value => onZoom(Number(value))} /></div>
      <div className="work-browser-display__inspectors">
        <button type="button" aria-pressed={inspector === 'console'} onClick={() => { onInspector(inspector === 'console' ? null : 'console'); close() }}><Icon name="terminal" size={15} />{t('browser.common.consoleTitle')}</button>
        <button type="button" aria-pressed={inspector === 'network'} onClick={() => { onInspector(inspector === 'network' ? null : 'network'); close() }}><Icon name="activity" size={15} />{t('browser.display.network')}</button>
      </div>
    </div>
  </Popover>
}
