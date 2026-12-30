import { memo, useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { ImageViewerDialog } from './ImageViewerDialog'
import { BrowserSnapshotResult } from './BrowserSnapshotResult'
import { parseToolResult, type ParsedToolResult, type ToolResultImage } from './tool-result'
import { AutomationCard } from '../../automations/AutomationCard'
import { parseAutomationReceipt } from '../../automations/automation-draft'
import { looksLikeStructuredResult, parseToolResultData } from './tool-result-data'
import { Markdown } from './Markdown'
import { useToolImageGallery } from './ToolImageGalleryProvider'
import { buildToolImageGallery, toolImageReference, type ToolImageGalleryGroup } from './tool-image-gallery'
import { CommandReceipts, LegacyCommandResult } from './CommandReceipt'
import { commandLogText, isCommandTool, parseCommandReceipts } from '@shared/command-receipt'
import { boundedToolResultJson, boundedToolResultText } from '@shared/tool-result-limit'
import { VirtualLog } from '@renderer/ui/VirtualLog'
import type { ChatFileContext } from './chat-link'
import './tool-result.css'

type PreviewSize = { width: number; height: number }

function ResultImage({ image, onOpen }: { image: ToolResultImage; onOpen: (size?: PreviewSize) => void }): JSX.Element {
  const t = useT()
  const [failedSource, setFailedSource] = useState('')
  const figureRef = useRef<HTMLElement>(null)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')
  const failed = failedSource === image.src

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

  return (
    <figure ref={figureRef} className="tool-result__image">
      {failed ? <div className="tool-result__image-error" role="status">{t('conversation.s2.toolResult.imageUnavailable')}</div> : (
        <button type="button" className="tool-result__preview" aria-label={t('conversation.s2.toolResult.zoomImageAria', { alt: image.alt })} onClick={event => {
          const img = event.currentTarget.querySelector('img')
          onOpen(img?.naturalWidth && img.naturalHeight ? { width: img.naturalWidth, height: img.naturalHeight } : undefined)
        }}>
          {visible ? (
            <img src={image.src} alt={image.alt} loading="lazy" decoding="async" onError={() => setFailedSource(image.src)} />
          ) : (
            <span
              className="tool-result__image-placeholder"
              style={{ display: 'block', width: '100%', minHeight: 120 }}
              aria-label={image.alt}
            />
          )}
        </button>
      )}
    </figure>
  )
}

/** The same renderer is used for parent tools, child tools and restored history. */
export const ToolResult = memo(function ToolResult({
  value,
  parsed,
  toolId,
  toolName,
  toolArgs,
  metadata,
  fileContext,
  active = true,
  textClassName
}: {
  value?: unknown
  parsed?: ParsedToolResult
  toolId?: string
  toolName?: string
  toolArgs?: unknown
  metadata?: Record<string, unknown>
  fileContext?: ChatFileContext
  active?: boolean
  textClassName?: string
}): JSX.Element {
  const t = useT()
  const result = useMemo(() => isCommandTool(toolName)
    ? { text: typeof value === 'string' ? boundedToolResultText(value) : value !== undefined ? boundedToolResultJson(value) : parsed?.text ?? '', images: [] }
    : parsed ?? parseToolResult(value), [parsed, value, toolName])
  const fallbackId = useId(), owner = useToolImageGallery()
  const localId = toolId ?? fallbackId
  const local = useMemo(() => buildToolImageGallery([{ toolId: localId, toolName: toolName ?? '', args: toolArgs, result }],
    { source: 0, sessionId: owner?.index.scope ?? fallbackId }), [localId, toolName, toolArgs, result, owner?.index.scope, fallbackId])
  // Freeze the opened receipts while annotating. A new render can enrich a
  // legacy group or replace the same page, but must not discard an active edit.
  const scope = owner?.index.scope ?? fallbackId
  const [selection, setSelection] = useState<{ group: ToolImageGalleryGroup; identity: string; open: boolean; scope: string; size?: PreviewSize } | null>(null)
  const group = selection?.group
  const selectedIndex = group?.items.findIndex(item => item.identity === selection?.identity) ?? -1
  const selected = selectedIndex >= 0 ? group?.items[selectedIndex] : undefined
  const openImage = (index: number, size?: PreviewSize): void => {
    const reference = toolImageReference(localId, index)
    const shared = owner?.index.images.get(reference)
    const sharedImage = shared && owner?.index.groups.get(shared.groupId)?.items.find(item => item.identity === shared.identity)
    // A newer receipt of the same page may replace an older one in the index.
    // Never substitute different pixels for the thumbnail the user selected.
    const target = sharedImage?.image.src === result.images[index].src ? shared : local.images.get(reference)
    const targetGroup = target && (owner?.index.groups.get(target.groupId) ?? local.groups.get(target.groupId))
    if (target && targetGroup) setSelection({ group: targetGroup, identity: target.identity, open: true, scope, size })
  }
  const navigate = (delta: number): void => {
    const next = group?.items[selectedIndex + delta]
    if (next && group) setSelection({ group, identity: next.identity, open: true, scope })
  }
  const data = useMemo(() => !result.images.length && !result.browserSnapshots?.length ? parseToolResultData(result.text) : null, [result])
  const receipt = useMemo(() => ['cron_create', 'cron_update', 'cron_delete'].includes(toolName ?? '')
    ? parseAutomationReceipt(value ?? result.text) : null, [toolName, value, result.text])
  const commandReceipts = useMemo(() => parseCommandReceipts(result.text, toolName), [result.text, toolName])
  if (commandReceipts) return <CommandReceipts receipts={commandReceipts} metadata={metadata} context={fileContext} active={active} args={toolArgs} />
  if (isCommandTool(toolName)) return <LegacyCommandResult text={commandLogText(result.text, toolName, metadata)} metadata={metadata} args={toolArgs} />
  if (receipt) return <AutomationCard receipt={receipt} />
  if (data) return <Markdown text={`\`\`\`json\n${result.text}\n\`\`\``} fileContext={fileContext} readOnly />
  if (!result.images.length && !result.browserSnapshots?.length) {
    // Unbounded or incomplete JSON is not a useful user-facing fallback. Keep
    // ordinary prose/logs verbatim, without exposing a second diagnostic view.
    if (looksLikeStructuredResult(result.text)) return <Markdown text={`\`\`\`\n${result.text}\n\`\`\``} fileContext={fileContext} readOnly />
    return <VirtualLog text={result.text} className={textClassName} />
  }
  return (
    <div className="tool-result">
      <div className="tool-result__images">
        {result.images.map((image, index) => <ResultImage key={`${index}:${image.alt}`} image={image} onOpen={size => openImage(index, size)} />)}
        {result.browserSnapshots?.map((snapshot, index) => <BrowserSnapshotResult key={`${index}:${snapshot.url}`} snapshot={snapshot} clickResult={toolName === 'browser_click'} />)}
      </div>
      <ImageViewerDialog src={selected?.image.src ?? null} title={selected?.image.alt ?? t('conversation.s2.toolResult.outputImageDefaultTitle')}
        placeholderSrc={selection?.size ? selected?.image.src : undefined} originalSize={selection?.size}
        imageIdentity={selected?.identity} filePath={selected?.image.documentPage?.path}
        positionLabel={group && group.items.length > 1 ? `${selectedIndex + 1} / ${group.items.length}` : undefined}
        open={Boolean(selection?.open && selection.scope === scope && selected && owner?.active !== false)}
        onClose={() => setSelection(previous => previous ? { ...previous, open: false } : null)}
        onPrevious={group && group.items.length > 1 ? () => navigate(-1) : undefined}
        onNext={group && group.items.length > 1 ? () => navigate(1) : undefined}
        canPrevious={selectedIndex > 0} canNext={Boolean(group && selectedIndex >= 0 && selectedIndex < group.items.length - 1)} />
    </div>
  )
})
