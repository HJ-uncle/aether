import { useEffect, useRef, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { ImageViewerDialog } from './ImageViewerDialog'
import type { ToolBrowserSnapshot } from './browser-snapshot'
import { BrowserClickPosition } from './BrowserClickPosition'

function SessionScreenshot({ screenshot, title }: { screenshot: NonNullable<ToolBrowserSnapshot['screenshot']>; title?: string }): JSX.Element {
  const t = useT()
  const resolvedTitle = title ?? t('conversation.s1.browserSnapshot.pageScreenshot')
  const source = screenshot.dataUrl
  const [expanded, setExpanded] = useState(false)
  const [failedSource, setFailedSource] = useState('')
  const figureRef = useRef<HTMLElement>(null)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')

  useEffect(() => {
    if (visible) return
    const node = figureRef.current
    if (!node || typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin: '320px 0px' }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [visible])

  return <figure ref={figureRef} className="tool-result__image">
    {failedSource === source ? <div className="tool-result__image-error" role="status">{t('conversation.s1.browserSnapshot.screenshotTemporarilyUnavailable')}</div> : (
      <button type="button" className="tool-result__preview" aria-label={t('conversation.s1.browserPreview.zoomTitle', { title: resolvedTitle })} onClick={() => setExpanded(true)}>
        {visible ? (
          <img src={source} width={screenshot.width} height={screenshot.height} alt={resolvedTitle} loading="lazy" decoding="async" onError={() => setFailedSource(source)} />
        ) : (
          <span
            className="tool-result__image-placeholder"
            style={{
              display: 'block',
              width: '100%',
              aspectRatio: screenshot.width > 0 && screenshot.height > 0 ? `${screenshot.width} / ${screenshot.height}` : '16 / 10'
            }}
            aria-label={resolvedTitle}
          />
        )}
      </button>
    )}
    <ImageViewerDialog src={source} placeholderSrc={source} originalSize={screenshot} title={resolvedTitle} open={expanded && failedSource !== source} onClose={() => setExpanded(false)} />
  </figure>
}

function SessionPageText({ text }: { text: string }): JSX.Element {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  const needsExpansion = text.length > 1200
  return <details className="tool-browser-snapshot__text">
    <summary>{t('conversation.s1.browserSnapshot.viewPageText')}</summary>
    <p>{expanded || !needsExpansion ? text : `${text.slice(0, 1200)}…`}</p>
    {needsExpansion ? <button type="button" className="tool-browser-snapshot__expand" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? t('conversation.s1.browserSnapshot.collapsePageText') : t('conversation.s1.browserSnapshot.expandPageText')}
    </button> : null}
  </details>
}

/** Render captured text as text; page content must never become executable HTML. */
export function BrowserSnapshotResult({ snapshot, clickResult = false }: {
  snapshot: ToolBrowserSnapshot
  clickResult?: boolean
}): JSX.Element {
  const t = useT()
  // Click geometry belongs to the pre-dispatch viewport, even after navigation.
  const interaction = snapshot.interaction
  const screenshot = snapshot.screenshot
  const hasScreenshot = screenshot || interaction?.screenshot
  const screenshotUnavailable = snapshot.screenshotUnavailable ?? snapshot.interaction?.screenshotUnavailable
  const pageText = snapshot.text.trim()
  return <section className="tool-browser-snapshot" aria-label={t('conversation.s1.browserSnapshot.ariaLabel')}>
    {snapshot.loading ? <div className="tool-browser-snapshot__status" role="status">{t('conversation.s1.browserSnapshot.loading')}</div> : null}
    {interaction ? <BrowserClickPosition click={interaction} /> : clickResult ? (
      <div className="tool-browser-click__missing">{t('conversation.s1.browserSnapshot.missingClickPosition')}</div>
    ) : null}
    {screenshot && interaction?.screenshot ? screenshot.dataUrl !== interaction.screenshot.dataUrl ? (
      <details className="tool-browser-snapshot__after"><summary>{t('conversation.s1.browserSnapshot.viewAfterClickPage')}</summary>
        <SessionScreenshot screenshot={screenshot} title={t('conversation.s1.browserSnapshot.afterClickScreenshot')} />
      </details>
    ) : null : screenshot ? <SessionScreenshot screenshot={screenshot} title={interaction || clickResult ? t('conversation.s1.browserSnapshot.afterClickScreenshot') : t('conversation.s1.browserSnapshot.pageScreenshot')} /> : null}
    {!hasScreenshot ? <>
      {!interaction ? <div className="tool-browser-snapshot__empty" role="status">
        {screenshotUnavailable ?? (snapshot.snapshotUnavailable ? t('conversation.s1.browserSnapshot.contentUnavailableNoScreenshot') : t('conversation.s1.browserSnapshot.noScreenshotAttached'))}
      </div> : null}
      {pageText ? <SessionPageText text={pageText} /> : null}
    </> : null}
    {interaction && snapshot.snapshotUnavailable ? <div className="tool-browser-snapshot__empty" role="status">
      {t('conversation.s1.browserSnapshot.actionExecutedPageUnavailable')}
      <details className="tool-browser-snapshot__text">
        <summary>{t('conversation.s1.browserSnapshot.viewDetails')}</summary>
        <p>{snapshot.snapshotUnavailable}</p>
      </details>
    </div> : null}
  </section>
}
