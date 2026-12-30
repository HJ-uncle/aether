import { captureSessionFileTarget, readFile } from '../workspace/fs-client'
import { documentBytes } from '../../features/documents/document-kind'
import { passiveDocumentHtml } from '../../features/documents/document-html'
import { prepareOfficeArchiveOffThread } from '../../features/documents/office-archive-client'
import type { WorkbenchCommand } from './client'
import type { XlsxPreviewNavigation, XlsxPreviewRegion } from '../../../../shared/office-render'
import { t } from '../i18n'

type OfficeRenderFormat = 'pptx' | 'docx' | 'xlsx' | 'pdf'

// Retain only one version owned by one source/session binding. Every request
// still re-reads and hashes the actual file before it may use these pages.
interface RenderedPages { pages: string[]; regions?: XlsxPreviewRegion[]; navigation?: XlsxPreviewNavigation }
let pageCache: { key: string; format: OfficeRenderFormat; document: RenderedPages; expiresAt: number } | undefined
const MAX_PAGE_CACHE_BYTES = 32 * 1024 * 1024
const MAX_PAGES = 100

const formatForPath = (path: string): OfficeRenderFormat => {
  const match = /\.([^.]+)$/i.exec(path)?.[1]?.toLowerCase()
  if (match === 'pptx' || match === 'docx' || match === 'xlsx' || match === 'pdf') return match
  throw new Error(t('core.officeRender.unsupportedFormat'))
}

async function renderPdfPages(data: ArrayBuffer, signal: AbortSignal): Promise<string[]> {
  const [library, workerSource] = await Promise.all([
    import('pdfjs-dist/legacy/build/pdf.mjs'),
    import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
  ])
  const worker = new Worker(workerSource.default, { type: 'module', name: 'aether-workbench-pdf' })
  const pdfWorker = library.PDFWorker.create({ port: worker })
  const loading = library.getDocument({ data, worker: pdfWorker, enableXfa: false, useWorkerFetch: false,
    disableAutoFetch: true, disableStream: true, maxImageSize: 20_000_000,
    isOffscreenCanvasSupported: false, useSystemFonts: true, useWasm: false, stopAtErrors: true })
  try {
    const pdf = await loading.promise
    if (pdf.numPages < 1 || pdf.numPages > MAX_PAGES) throw new Error(t('core.officeRender.pdfPageLimit', { max: MAX_PAGES }))
    const pages: string[] = []
    for (let index = 1; index <= pdf.numPages; index++) {
      signal.throwIfAborted()
      const page = await pdf.getPage(index)
      const natural = page.getViewport({ scale: 1 })
      const scale = Math.min(960 / natural.width, 540 / natural.height, 2)
      const viewport = page.getViewport({ scale })
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.ceil(viewport.width))
      canvas.height = Math.max(1, Math.ceil(viewport.height))
      const context = canvas.getContext('2d')
      if (!context) throw new Error(t('core.officeRender.pdfCanvasFailed'))
      await page.render({ canvas, canvasContext: context, viewport }).promise
      const dataUrl = canvas.toDataURL('image/png')
      pages.push(`<div class="aether-pdf-page"><img alt="${t('core.officeRender.pdfPageAlt', { page: index })}" src="${dataUrl}" /></div>`)
    }
    return pages
  } finally {
    await loading.destroy().catch(() => {})
    pdfWorker.destroy()
    worker.terminate()
  }
}

async function renderPages(format: OfficeRenderFormat, data: ArrayBuffer, signal: AbortSignal): Promise<RenderedPages> {
  if (format === 'pptx') {
    const [prepared, { pptxToHtml }] = await Promise.all([
      prepareOfficeArchiveOffThread(data, 'pptx', signal), import('@jvmr/pptx-to-html'),
    ])
    const pages = await pptxToHtml(prepared, { width: 960, height: 540, scaleToFit: true, letterbox: false })
    if (!pages.length || pages.length > MAX_PAGES) throw new Error(t('core.officeRender.pptxSlideLimit', { max: MAX_PAGES }))
    return { pages: pages.map(passiveDocumentHtml) }
  }
  if (format === 'docx') {
    const { renderDocxPages } = await import('./docx-render')
    return { pages: await renderDocxPages(data, signal) }
  }
  if (format === 'xlsx') {
    const { renderXlsxDocument } = await import('./render-xlsx')
    return renderXlsxDocument(data, signal)
  }
  return { pages: await renderPdfPages(data, signal) }
}

export async function renderWorkbenchPage(sessionId: string, args: WorkbenchCommand['args'], current: () => boolean): Promise<Record<string, unknown>> {
  if (typeof args.path !== 'string' || !Number.isInteger(args.page) || !args.page || args.page < 1 || args.page > MAX_PAGES ||
    typeof args.expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(args.expectedHash)) throw new Error(t('core.officeRender.missingVersionOrPage'))
  const format = formatForPath(args.path)
  const regionPreview = format === 'docx' || format === 'xlsx'
  const unit = regionPreview ? t('core.officeRender.unitRegion') : t('core.officeRender.unitPage')
  const assertCurrent = (): void => { if (!current()) throw new Error(t('core.officeRender.sessionExpired')) }
  assertCurrent()
  const target = await captureSessionFileTarget(sessionId)
  assertCurrent()
  const file = await readFile(args.path, target)
  assertCurrent()
  if (file.truncated || file.tooLarge || !file.base64) throw new Error(t('core.officeRender.readIncomplete', { format: format.toUpperCase() }))
  const data = documentBytes(file.base64, file.size)
  const digest = await crypto.subtle.digest('SHA-256', data)
  const sha256 = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('')
  if (sha256 !== args.expectedHash) throw new Error(t('core.officeRender.hashChanged'))
  const key = JSON.stringify([target.key, args.path, sha256, format])
  if (pageCache && (pageCache.key !== key || pageCache.expiresAt < Date.now())) pageCache = undefined
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60_000)
  try {
    let rendered = pageCache?.document
    if (!rendered) {
      rendered = await renderPages(format, data, controller.signal)
      assertCurrent(); controller.signal.throwIfAborted()
      const { pages } = rendered
      if (pages.length <= MAX_PAGES && pages.reduce((size, html) => size + html.length * 2, 0) <= MAX_PAGE_CACHE_BYTES) {
        pageCache = { key, format, document: rendered, expiresAt: Date.now() + 120_000 }
      }
    }
    const { pages } = rendered
    if (!pages.length || args.page > pages.length) throw new Error(regionPreview ? t('core.officeRender.outOfRangeRegion', { count: pages.length }) : t('core.officeRender.outOfRangePage', { count: pages.length }))
    const html = passiveDocumentHtml(pages[args.page - 1])
    if (!target.expectedEngine) throw new Error(t('core.officeRender.engineNotReady'))
    const image = await window.aether.office.renderPage({ html, format, sessionId, path: args.path, sha256, page: args.page,
      pageCount: pages.length, expectedEngine: target.expectedEngine })
    assertCurrent()
    return { ...image, sessionId, path: args.path, sha256, page: args.page, pageCount: pages.length,
      renderer: `aether-${format}-preview-${regionPreview ? '2.0.0' : '1.0.0'}`, mimeType: 'image/png', hasDataUrl: true,
      visualVerification: false,
      ...(rendered.navigation ? { currentRegion: rendered.regions![args.page - 1], navigation: rendered.navigation } : {}),
      description: t('core.officeRender.description', { format: format.toUpperCase(), page: args.page, total: pages.length, unit, regionNote: regionPreview ? t('core.officeRender.regionNote') : '' }),
      boundary: format === 'pdf'
        ? t('core.officeRender.boundaryPdf')
        : format === 'xlsx'
          ? t('core.officeRender.boundaryXlsx')
          : format === 'docx'
            ? t('core.officeRender.boundaryDocx')
            : t('core.officeRender.boundaryPptx') }
  } finally { clearTimeout(timer); controller.abort() }
}
